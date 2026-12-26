// Deterministic Teenage Engineering (TE) paper-instrument Article AI Info Card
// renderer (Canvas 2D @2x PNG + standalone editable offline HTML).
//
// Strict visual grammar:
// - Warm grey paper surface, crisp black ink, muted secondary ink, single red
//   accent (capped at max 2 accented spans card-wide: max 1 in title + max 1 in
//   closer).
// - 1px fine dividers, 8px solid black square claim prefix, tabular-nums mono
//   readouts, zero border-radius, zero shadows, zero gradients, zero emoji.
// - Offline QR code in footer safe zone (>= 44px bottom margin) + toggleable
//   Papr brand attribution footer.

import { drawQrToCanvas, renderQrSvg } from "./offlineQrCode";

export type ArticleInfoCardAspect = "1:1" | "3:4" | "5:2";

export interface ArticleInfoCardColumn {
  index: string;
  label: string;
  body: string;
}

export interface ArticleInfoCardMetric {
  label: string;
  value: string;
}

export interface ArticleInfoCardSpec {
  label: string;
  value: string;
}

export interface ArticleInfoCardData {
  topMeta: string;
  title: string;
  titleAccent?: string | null;
  lead: string;
  columns: ArticleInfoCardColumn[];
  metrics: ArticleInfoCardMetric[];
  specs: ArticleInfoCardSpec[];
  claim: string;
  closer: string;
  sourceUrl: string;
}

export interface ArticleInfoCardRenderOptions {
  aspect?: ArticleInfoCardAspect;
  /** Pixel density multiplier (defaults to 2 for @2x crisp PNG export). */
  scale?: number;
  /** Toggle right-side Papr brand footer (defaults to true). */
  showBrandFooter?: boolean;
  brandFooterText?: string;
  brandFooterSubtext?: string;
}

export interface ArticleInfoCardDimensions {
  aspect: ArticleInfoCardAspect;
  logicalWidth: number;
  logicalHeight: number;
  scale: number;
  pixelWidth: number;
  pixelHeight: number;
}

export interface AccentSegment {
  text: string;
  accent: boolean;
}

/** Canonical Teenage Engineering (TE) paper-instrument color tokens. */
export const TE_CARD_PALETTE = Object.freeze({
  paper: "#f4f3f0",
  ink: "#111111",
  muted: "#6e6e6e",
  accent: "#c82513",
  rule: "#d4d2cc",
  qrBg: "#ffffff",
});

const FONT_SANS =
  '"Inter Tight Variable", "Inter Tight", -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif';
const FONT_MONO =
  '"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

const DEFAULT_BRAND_FOOTER_TEXT = "Summarized by Papr · 扫码读原文";
const DEFAULT_BRAND_FOOTER_SUBTEXT = "papr.app";

const ASPECT_LOGICAL_SIZE: Record<
  ArticleInfoCardAspect,
  { width: number; height: number }
> = {
  "1:1": { width: 1200, height: 1200 },
  "3:4": { width: 1200, height: 1600 },
  "5:2": { width: 1500, height: 600 },
};

/** Compute logical and scaled pixel dimensions for a given aspect ratio. */
export function getArticleInfoCardDimensions(
  aspect: ArticleInfoCardAspect = "1:1",
  scale = 2,
): ArticleInfoCardDimensions {
  const resolvedAspect: ArticleInfoCardAspect =
    aspect === "1:1" || aspect === "3:4" || aspect === "5:2" ? aspect : "1:1";
  const preset = ASPECT_LOGICAL_SIZE[resolvedAspect];
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 2;
  return {
    aspect: resolvedAspect,
    logicalWidth: preset.width,
    logicalHeight: preset.height,
    scale: safeScale,
    pixelWidth: Math.round(preset.width * safeScale),
    pixelHeight: Math.round(preset.height * safeScale),
  };
}

function isEmojiCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1f1e6 && cp <= 0x1f1ff) ||
    (cp >= 0x1f300 && cp <= 0x1f5ff) ||
    (cp >= 0x1f600 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f700 && cp <= 0x1f77f) ||
    (cp >= 0x1f780 && cp <= 0x1f7ff) ||
    (cp >= 0x1f800 && cp <= 0x1f8ff) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x1fa00 && cp <= 0x1faff) ||
    (cp >= 0x231a && cp <= 0x231b) ||
    (cp >= 0x23e9 && cp <= 0x23fa) ||
    (cp >= 0x2600 && cp <= 0x26ff) ||
    (cp >= 0x2700 && cp <= 0x27bf) ||
    cp === 0x203c ||
    cp === 0x2049 ||
    cp === 0x2b50 ||
    cp === 0x2b55 ||
    cp === 0xfe0e ||
    cp === 0xfe0f ||
    cp === 0x200d ||
    cp === 0x20e3 ||
    (cp >= 0xe0020 && cp <= 0xe007f)
  );
}

/**
 * Restrict `raw` to a well-formed `http:` or `https:` URL with a non-empty host
 * and no control characters. Returns `""` for unsafe or invalid inputs.
 */
export function sanitizeHttpUrl(raw: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  for (const ch of trimmed) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return "";
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "";
    }
    if (!parsed.hostname) return "";
    return trimmed;
  } catch {
    return "";
  }
}

/**
 * Strip all Emoji / pictograph codepoints and collapse redundant whitespace
 * while preserving CJK, Latin, digits, and editorial punctuation.
 */
export function stripEmoji(text: string): string {
  let out = "";
  let prevSpace = false;
  for (const ch of text ?? "") {
    const cp = ch.codePointAt(0);
    if (cp === undefined || isEmojiCodePoint(cp)) continue;
    if (/\s/.test(ch)) {
      if (out.length > 0 && !prevSpace) {
        out += " ";
        prevSpace = true;
      }
    } else {
      out += ch;
      prevSpace = false;
    }
  }
  return out.trim();
}

/**
 * Parse `==accent==` spans inside `text`, keeping at most `maxAccents` accented
 * spans. Any overflow markers are automatically demoted to normal ink text.
 */
export function parseAccentSegments(
  text: string,
  maxAccents: number,
): AccentSegment[] {
  const clean = stripEmoji(text);
  const segments: AccentSegment[] = [];
  let kept = 0;
  let cursor = 0;

  const pushSeg = (segText: string, accent: boolean) => {
    if (!segText) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.accent === accent) {
      prev.text += segText;
    } else {
      segments.push({ text: segText, accent });
    }
  };

  while (cursor < clean.length) {
    const open = clean.indexOf("==", cursor);
    if (open === -1) {
      pushSeg(clean.slice(cursor), false);
      break;
    }
    if (open > cursor) {
      pushSeg(clean.slice(cursor, open), false);
    }
    const close = clean.indexOf("==", open + 2);
    if (close === -1) {
      // Drop stray unclosed `==` delimiter.
      pushSeg(clean.slice(open + 2), false);
      break;
    }
    const inner = clean.slice(open + 2, close).trim();
    cursor = close + 2;
    if (!inner) continue;
    if (kept < maxAccents) {
      pushSeg(inner, true);
      kept += 1;
    } else {
      pushSeg(inner, false);
    }
  }

  return segments;
}

function serializeAccentSegments(segments: readonly AccentSegment[]): string {
  return segments
    .map((s) => (s.accent ? `==${s.text}==` : s.text))
    .join("")
    .trim();
}

function stripAccentMarkers(text: string): string {
  return parseAccentSegments(text, 0)
    .map((s) => s.text)
    .join("")
    .trim();
}

/**
 * Normalize an `ArticleInfoCardData` payload: strips Emoji from every field,
 * enforces the strict card-wide red accent budget (max 1 in `title` + max 1 in
 * `closer`, 0 elsewhere), and guarantees 3 columns (`01`/`02`/`03`) and 4 metrics.
 */
export function normalizeArticleInfoCardData(
  data: ArticleInfoCardData,
): ArticleInfoCardData {
  const topMeta = stripAccentMarkers(data.topMeta) || "ARTICLE";

  let titleSegs = parseAccentSegments(data.title, 1);
  if (
    !titleSegs.some((s) => s.accent) &&
    data.titleAccent &&
    stripAccentMarkers(data.titleAccent)
  ) {
    const accentTarget = stripAccentMarkers(data.titleAccent);
    const plainTitle = titleSegs.map((s) => s.text).join("");
    const idx = plainTitle.indexOf(accentTarget);
    if (idx !== -1) {
      const wrapped =
        `${plainTitle.slice(0, idx)}==${accentTarget}==` +
        plainTitle.slice(idx + accentTarget.length);
      titleSegs = parseAccentSegments(wrapped, 1);
    }
  }
  const title = serializeAccentSegments(titleSegs) || "Untitled Article";
  const titleAccent = titleSegs.find((s) => s.accent)?.text ?? null;

  const lead = stripAccentMarkers(data.lead) || stripAccentMarkers(title);

  const rawCols = Array.isArray(data.columns) ? data.columns : [];
  const columns: ArticleInfoCardColumn[] = [];
  for (let i = 0; i < 3; i += 1) {
    const src = rawCols[i];
    const index = String(i + 1).padStart(2, "0");
    columns.push({
      index,
      label: stripAccentMarkers(src?.label ?? "") || `POINT ${index}`,
      body: stripAccentMarkers(src?.body ?? "") || "—",
    });
  }

  const rawMetrics = Array.isArray(data.metrics) ? data.metrics : [];
  const metrics: ArticleInfoCardMetric[] = [];
  for (let i = 0; i < 4; i += 1) {
    const src = rawMetrics[i];
    const num = String(i + 1).padStart(2, "0");
    metrics.push({
      label: stripAccentMarkers(src?.label ?? "") || `METRIC ${num}`,
      value: stripAccentMarkers(src?.value ?? "") || "—",
    });
  }

  const rawSpecs = Array.isArray(data.specs) ? data.specs : [];
  const specs: ArticleInfoCardSpec[] = rawSpecs
    .map((s) => ({
      label: stripAccentMarkers(s?.label ?? ""),
      value: stripAccentMarkers(s?.value ?? ""),
    }))
    .filter((s) => s.label.length > 0 || s.value.length > 0)
    .slice(0, 6)
    .map((s) => ({
      label: s.label || "SPEC",
      value: s.value || "—",
    }));
  if (specs.length === 0) {
    specs.push({ label: "SOURCE", value: topMeta });
  }

  const claim = stripAccentMarkers(data.claim) || lead;
  const closerSegs = parseAccentSegments(data.closer, 1);
  const closer = serializeAccentSegments(closerSegs);
  const sourceUrl = sanitizeHttpUrl(data.sourceUrl);

  return {
    topMeta,
    title,
    titleAccent,
    lead,
    columns,
    metrics,
    specs,
    claim,
    closer,
    sourceUrl,
  };
}

/**
 * Format a source URL for compact display next to the QR code, stripping the
 * protocol prefix and gracefully truncating long paths with a middle ellipsis.
 */
export function truncateDisplayUrl(url: string, maxChars = 54): string {
  const cleaned = (url ?? "").trim().replace(/^https?:\/\//i, "");
  if (!cleaned) return "papr.app";
  if (cleaned.length <= maxChars) return cleaned;
  const keepHead = Math.max(12, Math.floor(maxChars * 0.65));
  const keepTail = Math.max(6, maxChars - keepHead - 1);
  return `${cleaned.slice(0, keepHead)}…${cleaned.slice(-keepTail)}`;
}

// ─────────────────────────── Canvas 2D helpers ───────────────────────────

function setFont(
  ctx: CanvasRenderingContext2D,
  weight: number,
  size: number,
  family: string,
): void {
  ctx.font = `${weight} ${size}px ${family}`;
}

function drawRule(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): void {
  ctx.save();
  ctx.strokeStyle = TE_CARD_PALETTE.rule;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(Math.round(x1) + 0.5, Math.round(y1) + 0.5);
  ctx.lineTo(Math.round(x2) + 0.5, Math.round(y2) + 0.5);
  ctx.stroke();
  ctx.restore();
}

function tokenizeForWrap(text: string): string[] {
  const tokens: string[] = [];
  let buf = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const isCjk =
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0xff00 && cp <= 0xffef);
    if (ch === " ") {
      if (buf) {
        tokens.push(buf);
        buf = "";
      }
      tokens.push(" ");
    } else if (isCjk) {
      if (buf) {
        tokens.push(buf);
        buf = "";
      }
      tokens.push(ch);
    } else {
      buf += ch;
    }
  }
  if (buf) tokens.push(buf);
  return tokens;
}

function wrapPlainText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const clean = text.trim();
  if (!clean || maxLines <= 0) return [];
  const tokens = tokenizeForWrap(clean);
  const lines: string[] = [];
  let current = "";

  const pushLine = (line: string) => {
    lines.push(line.trimEnd());
  };

  for (const tok of tokens) {
    if (tok === " " && !current) continue;
    const candidate = current + tok;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current) {
      pushLine(current);
      current = tok === " " ? "" : tok;
    } else {
      // Hard-break an overly long single token
      let part = "";
      for (const ch of tok) {
        if (ctx.measureText(part + ch).width > maxWidth && part) {
          pushLine(part);
          if (lines.length >= maxLines) {
            part = "";
            break;
          }
          part = ch;
        } else {
          part += ch;
        }
      }
      current = part;
    }
    if (lines.length >= maxLines) break;
  }
  if (current && lines.length < maxLines) {
    pushLine(current);
  }

  // Add ellipsis if text was truncated at maxLines
  if (lines.length === maxLines && tokens.length > 0) {
    const joined = lines.join("");
    const compactOrig = clean.replace(/\s+/g, "");
    const compactJoined = joined.replace(/\s+/g, "");
    if (compactJoined.length < compactOrig.length) {
      const chars = Array.from(lines[maxLines - 1]);
      while (
        chars.length > 1 &&
        ctx.measureText(`${chars.join("")}…`).width > maxWidth
      ) {
        chars.pop();
      }
      lines[maxLines - 1] = `${chars.join("").trimEnd()}…`;
    }
  }

  return lines;
}

interface StyledToken {
  text: string;
  accent: boolean;
}

function wrapAccentSegments(
  ctx: CanvasRenderingContext2D,
  segments: readonly AccentSegment[],
  maxWidth: number,
  maxLines: number,
): StyledToken[][] {
  if (maxLines <= 0) return [];
  const atoms: StyledToken[] = [];
  for (const seg of segments) {
    for (const tok of tokenizeForWrap(seg.text)) {
      atoms.push({ text: tok, accent: seg.accent });
    }
  }

  const lines: StyledToken[][] = [];
  let current: StyledToken[] = [];
  let currentWidth = 0;
  let truncated = false;

  const pushPart = (text: string, accent: boolean, width: number) => {
    const prev = current[current.length - 1];
    if (prev && prev.accent === accent) {
      prev.text += text;
    } else {
      current.push({ text, accent });
    }
    currentWidth += width;
  };

  const pushCurrent = () => {
    while (
      current.length > 0 &&
      current[current.length - 1].text.trim() === ""
    ) {
      current.pop();
    }
    if (current.length > 0) {
      lines.push(current);
    }
    current = [];
    currentWidth = 0;
  };

  const hardBreakAtom = (atom: StyledToken) => {
    const chars = Array.from(atom.text);
    for (const ch of chars) {
      const chW = ctx.measureText(ch).width;
      if (currentWidth + chW > maxWidth && current.length > 0) {
        pushCurrent();
        if (lines.length >= maxLines) {
          truncated = true;
          return;
        }
      }
      pushPart(ch, atom.accent, chW);
    }
  };

  for (const atom of atoms) {
    if (atom.text === " " && current.length === 0) continue;
    const w = ctx.measureText(atom.text).width;
    if (currentWidth + w <= maxWidth) {
      pushPart(atom.text, atom.accent, w);
      continue;
    }
    if (current.length > 0) {
      pushCurrent();
      if (lines.length >= maxLines) {
        truncated = true;
        break;
      }
      if (atom.text === " ") continue;
    }
    if (w <= maxWidth) {
      pushPart(atom.text, atom.accent, w);
    } else {
      hardBreakAtom(atom);
      if (truncated) break;
    }
  }
  if (current.length > 0 && lines.length < maxLines) {
    pushCurrent();
  }

  if (truncated && lines.length > 0) {
    const lastLine = lines[lines.length - 1];
    const measureLine = () =>
      ctx.measureText(lastLine.map((t) => t.text).join("")).width;
    const ellipsisW = ctx.measureText("…").width;
    while (lastLine.length > 0 && measureLine() + ellipsisW > maxWidth) {
      const lastTok = lastLine[lastLine.length - 1];
      const chars = Array.from(lastTok.text);
      if (chars.length <= 1) {
        if (lastLine.length === 1) break;
        lastLine.pop();
      } else {
        chars.pop();
        lastTok.text = chars.join("");
      }
    }
    while (lastLine.length > 0) {
      const lastTok = lastLine[lastLine.length - 1];
      const trimmed = lastTok.text.trimEnd();
      if (trimmed.length === 0 && lastLine.length > 1) {
        lastLine.pop();
      } else {
        lastTok.text = trimmed;
        break;
      }
    }
    lastLine.push({ text: "…", accent: false });
  }

  return lines;
}

function drawStyledLines(
  ctx: CanvasRenderingContext2D,
  lines: readonly StyledToken[][],
  x: number,
  startY: number,
  lineHeight: number,
): number {
  let y = startY;
  for (const line of lines) {
    let cursorX = x;
    for (const tok of line) {
      ctx.fillStyle = tok.accent ? TE_CARD_PALETTE.accent : TE_CARD_PALETTE.ink;
      ctx.fillText(tok.text, cursorX, y);
      cursorX += ctx.measureText(tok.text).width;
    }
    y += lineHeight;
  }
  return y;
}

function drawPlainLines(
  ctx: CanvasRenderingContext2D,
  lines: readonly string[],
  x: number,
  startY: number,
  lineHeight: number,
  color: string,
): number {
  ctx.fillStyle = color;
  let y = startY;
  for (const line of lines) {
    ctx.fillText(line, x, y);
    y += lineHeight;
  }
  return y;
}

function renderVerticalCard(
  ctx: CanvasRenderingContext2D,
  card: ArticleInfoCardData,
  width: number,
  height: number,
  aspect: "1:1" | "3:4",
  showBrandFooter: boolean,
  brandFooterText: string,
  brandFooterSubtext: string,
): void {
  const isTall = aspect === "3:4";
  const padX = 64;
  const padTop = isTall ? 60 : 52;
  const bottomSafe = 52; // Strictly >= 44px safe bottom margin
  const contentW = width - padX * 2;

  ctx.textBaseline = "top";

  // ── 1. Top metadata bar ──────────────────────────────────────
  let y = padTop;
  setFont(ctx, 500, 13, FONT_MONO);
  ctx.fillStyle = TE_CARD_PALETTE.muted;
  const metaText = card.topMeta.toUpperCase();
  ctx.fillText(metaText, padX, y);

  const badge = `TE-CARD // ${aspect}`;
  const badgeW = ctx.measureText(badge).width;
  ctx.fillText(badge, width - padX - badgeW, y);
  y += 28;
  drawRule(ctx, padX, y, width - padX, y);
  y += isTall ? 28 : 22;

  // ── 2. Headline (max 1 red accent) + Lead ────────────────────
  const titleSize = isTall ? 48 : 42;
  const titleLH = Math.round(titleSize * 1.18);
  setFont(ctx, 700, titleSize, FONT_SANS);
  const titleLines = wrapAccentSegments(
    ctx,
    parseAccentSegments(card.title, 1),
    contentW,
    isTall ? 3 : 2,
  );
  y = drawStyledLines(ctx, titleLines, padX, y, titleLH);
  y += isTall ? 18 : 14;

  const leadSize = isTall ? 20 : 18;
  const leadLH = Math.round(leadSize * 1.45);
  setFont(ctx, 400, leadSize, FONT_SANS);
  const leadLines = wrapPlainText(ctx, card.lead, contentW, isTall ? 3 : 2);
  y = drawPlainLines(ctx, leadLines, padX, y, leadLH, TE_CARD_PALETTE.muted);
  y += isTall ? 28 : 20;

  // ── Footer safe area coordinates (pinned to bottom) ──────────
  const qrSize = isTall ? 88 : 76;
  const footerTop = height - bottomSafe - qrSize - 20;

  // ── Claim & Closer band coordinates (above footer) ───────────
  const claimBandH = isTall ? 148 : 124;
  const claimTop = footerTop - claimBandH;

  // ── Specs band coordinates ───────────────────────────────────
  const specRows = Math.min(3, Math.ceil(card.specs.length / 2));
  const specRowH = isTall ? 38 : 32;
  const specsH = specRows * specRowH + 28;
  const specsTop = claimTop - specsH;

  // ── Metrics 4-cell strip coordinates ─────────────────────────
  const metricsH = isTall ? 116 : 96;
  const metricsTop = specsTop - metricsH;

  // ── 3. Three judgment columns (fills space from y..metricsTop) ─
  drawRule(ctx, padX, y, width - padX, y);
  const colTop = y + (isTall ? 24 : 18);
  const colBottom = metricsTop - (isTall ? 22 : 16);
  const colGap = 24;
  const colW = (contentW - colGap * 2) / 3;

  for (let i = 0; i < 3; i += 1) {
    const col = card.columns[i];
    const cx = padX + i * (colW + colGap);
    if (i > 0) {
      drawRule(ctx, cx - colGap / 2, y, cx - colGap / 2, metricsTop);
    }

    setFont(ctx, 600, 13, FONT_MONO);
    ctx.fillStyle = TE_CARD_PALETTE.muted;
    ctx.fillText(col.index, cx, colTop);

    setFont(ctx, 700, isTall ? 20 : 18, FONT_SANS);
    ctx.fillStyle = TE_CARD_PALETTE.ink;
    const labelLines = wrapPlainText(ctx, col.label, colW, 1);
    ctx.fillText(labelLines[0] ?? col.label, cx, colTop + 22);

    const bodySize = isTall ? 16 : 15;
    const bodyLH = Math.round(bodySize * 1.5);
    const bodyStartY = colTop + 52;
    const availH = Math.max(bodyLH, colBottom - bodyStartY);
    const maxBodyLines = Math.max(2, Math.floor(availH / bodyLH));
    setFont(ctx, 400, bodySize, FONT_SANS);
    const bodyLines = wrapPlainText(ctx, col.body, colW, maxBodyLines);
    drawPlainLines(ctx, bodyLines, cx, bodyStartY, bodyLH, TE_CARD_PALETTE.ink);
  }

  // ── 4. Four-cell metrics strip (tabular monospace) ───────────
  drawRule(ctx, padX, metricsTop, width - padX, metricsTop);
  const metricCellW = contentW / 4;
  for (let i = 0; i < 4; i += 1) {
    const m = card.metrics[i];
    const mx = padX + i * metricCellW;
    const innerPad = i === 0 ? 0 : 16;
    if (i > 0) {
      drawRule(ctx, mx, metricsTop, mx, specsTop);
    }
    setFont(ctx, 500, 12, FONT_MONO);
    ctx.fillStyle = TE_CARD_PALETTE.muted;
    const mLabel = wrapPlainText(
      ctx,
      m.label.toUpperCase(),
      metricCellW - innerPad - 8,
      1,
    );
    ctx.fillText(mLabel[0] ?? m.label, mx + innerPad, metricsTop + 18);

    setFont(ctx, 700, isTall ? 26 : 22, FONT_MONO);
    ctx.fillStyle = TE_CARD_PALETTE.ink;
    const mVal = wrapPlainText(ctx, m.value, metricCellW - innerPad - 8, 1);
    ctx.fillText(mVal[0] ?? m.value, mx + innerPad, metricsTop + 44);
  }

  // ── 5. Two-column specs / fact index ─────────────────────────
  drawRule(ctx, padX, specsTop, width - padX, specsTop);
  const halfW = (contentW - 32) / 2;
  const specStartY = specsTop + 16;
  for (let i = 0; i < Math.min(6, card.specs.length); i += 1) {
    const spec = card.specs[i];
    const colIdx = i % 2;
    const rowIdx = Math.floor(i / 2);
    const sx = padX + colIdx * (halfW + 32);
    const sy = specStartY + rowIdx * specRowH;

    setFont(ctx, 600, 12, FONT_MONO);
    ctx.fillStyle = TE_CARD_PALETTE.muted;
    const labelText = `${spec.label.toUpperCase()}:`;
    ctx.fillText(labelText, sx, sy + 2);
    const labelW = Math.min(
      halfW * 0.42,
      ctx.measureText(labelText).width + 10,
    );

    setFont(ctx, 500, 14, FONT_SANS);
    ctx.fillStyle = TE_CARD_PALETTE.ink;
    const valLines = wrapPlainText(ctx, spec.value, halfW - labelW, 1);
    ctx.fillText(valLines[0] ?? spec.value, sx + labelW, sy);
  }

  // ── 6. Core claim (8px solid black square) + Closer (max 1 accent) ──
  drawRule(ctx, padX, claimTop, width - padX, claimTop);
  const claimY = claimTop + 22;
  // 8px solid black square prefix
  ctx.fillStyle = TE_CARD_PALETTE.ink;
  ctx.fillRect(padX, claimY + 7, 8, 8);

  setFont(ctx, 700, isTall ? 20 : 18, FONT_SANS);
  const claimLines = wrapPlainText(ctx, card.claim, contentW - 22, 2);
  const afterClaimY = drawPlainLines(
    ctx,
    claimLines,
    padX + 20,
    claimY,
    isTall ? 28 : 25,
    TE_CARD_PALETTE.ink,
  );

  if (card.closer) {
    setFont(ctx, 500, isTall ? 17 : 15, FONT_SANS);
    const closerLines = wrapAccentSegments(
      ctx,
      parseAccentSegments(card.closer, 1),
      contentW - 22,
      2,
    );
    drawStyledLines(
      ctx,
      closerLines,
      padX + 20,
      afterClaimY + 6,
      isTall ? 24 : 21,
    );
  }

  // ── 7. Footer safe zone (QR + URL on left; toggleable brand on right) ─
  drawRule(ctx, padX, footerTop, width - padX, footerTop);
  const qrY = footerTop + 20;
  drawQrToCanvas(ctx, card.sourceUrl || "https://papr.app", padX, qrY, qrSize, {
    quietZone: 4,
    fg: TE_CARD_PALETTE.ink,
    bg: TE_CARD_PALETTE.qrBg,
  });

  const urlX = padX + qrSize + 18;
  setFont(ctx, 600, 11, FONT_MONO);
  ctx.fillStyle = TE_CARD_PALETTE.muted;
  ctx.fillText("SOURCE QR // SCAN TO READ", urlX, qrY + 12);

  setFont(ctx, 500, 13, FONT_MONO);
  ctx.fillStyle = TE_CARD_PALETTE.ink;
  const displayUrl = truncateDisplayUrl(card.sourceUrl, 48);
  ctx.fillText(displayUrl, urlX, qrY + 34);

  if (showBrandFooter) {
    setFont(ctx, 700, 13, FONT_MONO);
    ctx.fillStyle = TE_CARD_PALETTE.ink;
    const brandW = ctx.measureText(brandFooterText).width;
    ctx.fillText(brandFooterText, width - padX - brandW, qrY + 18);

    if (brandFooterSubtext) {
      setFont(ctx, 400, 12, FONT_MONO);
      ctx.fillStyle = TE_CARD_PALETTE.muted;
      const subW = ctx.measureText(brandFooterSubtext).width;
      ctx.fillText(brandFooterSubtext, width - padX - subW, qrY + 40);
    }
  }
}

function renderWideCoverCard(
  ctx: CanvasRenderingContext2D,
  card: ArticleInfoCardData,
  width: number,
  height: number,
  showBrandFooter: boolean,
  brandFooterText: string,
  brandFooterSubtext: string,
): void {
  const padX = 48;
  const padTop = 34;
  const bottomSafe = 44; // Strictly >= 44px safe bottom margin
  const contentW = width - padX * 2;
  const leftW = Math.round(contentW * 0.64);
  const dividerX = padX + leftW + 24;
  const rightX = dividerX + 24;
  const rightW = width - padX - rightX;

  ctx.textBaseline = "top";

  // Vertical column separator
  drawRule(ctx, dividerX, padTop, dividerX, height - bottomSafe);

  // ── Left editorial panel ─────────────────────────────────────
  let y = padTop;
  setFont(ctx, 500, 12, FONT_MONO);
  ctx.fillStyle = TE_CARD_PALETTE.muted;
  ctx.fillText(`${card.topMeta.toUpperCase()}  //  5:2`, padX, y);
  y += 24;
  drawRule(ctx, padX, y, padX + leftW, y);
  y += 16;

  setFont(ctx, 700, 34, FONT_SANS);
  const titleLines = wrapAccentSegments(
    ctx,
    parseAccentSegments(card.title, 1),
    leftW,
    2,
  );
  y = drawStyledLines(ctx, titleLines, padX, y, 40);
  y += 10;

  setFont(ctx, 400, 16, FONT_SANS);
  const leadLines = wrapPlainText(ctx, card.lead, leftW, 2);
  y = drawPlainLines(ctx, leadLines, padX, y, 22, TE_CARD_PALETTE.muted);
  y += 14;

  // Compact 3-column strip
  drawRule(ctx, padX, y, padX + leftW, y);
  const colY = y + 14;
  const claimY = height - bottomSafe - 84;
  const colGap = 18;
  const colW = (leftW - colGap * 2) / 3;
  for (let i = 0; i < 3; i += 1) {
    const col = card.columns[i];
    const cx = padX + i * (colW + colGap);
    if (i > 0) {
      drawRule(ctx, cx - colGap / 2, y, cx - colGap / 2, claimY - 12);
    }
    setFont(ctx, 600, 11, FONT_MONO);
    ctx.fillStyle = TE_CARD_PALETTE.muted;
    ctx.fillText(col.index, cx, colY);

    setFont(ctx, 700, 15, FONT_SANS);
    ctx.fillStyle = TE_CARD_PALETTE.ink;
    const lbl = wrapPlainText(ctx, col.label, colW, 1);
    ctx.fillText(lbl[0] ?? col.label, cx, colY + 16);

    setFont(ctx, 400, 13, FONT_SANS);
    const maxLines = Math.max(2, Math.floor((claimY - 18 - (colY + 38)) / 18));
    const bLines = wrapPlainText(ctx, col.body, colW, maxLines);
    drawPlainLines(ctx, bLines, cx, colY + 38, 18, TE_CARD_PALETTE.ink);
  }

  // Claim + closer at bottom of left panel
  drawRule(ctx, padX, claimY - 12, padX + leftW, claimY - 12);
  ctx.fillStyle = TE_CARD_PALETTE.ink;
  ctx.fillRect(padX, claimY + 6, 8, 8);
  setFont(ctx, 700, 16, FONT_SANS);
  const cLines = wrapPlainText(ctx, card.claim, leftW - 20, 2);
  const afterClaim = drawPlainLines(
    ctx,
    cLines,
    padX + 18,
    claimY,
    21,
    TE_CARD_PALETTE.ink,
  );
  if (card.closer) {
    setFont(ctx, 500, 14, FONT_SANS);
    const closerLines = wrapAccentSegments(
      ctx,
      parseAccentSegments(card.closer, 1),
      leftW - 20,
      1,
    );
    drawStyledLines(ctx, closerLines, padX + 18, afterClaim + 4, 18);
  }

  // ── Right instrument panel: 2x2 Metrics + Specs + QR Footer ──
  let ry = padTop;
  const cellW = rightW / 2;
  const cellH = 74;
  for (let i = 0; i < 4; i += 1) {
    const m = card.metrics[i];
    const colIdx = i % 2;
    const rowIdx = Math.floor(i / 2);
    const mx = rightX + colIdx * cellW;
    const my = ry + rowIdx * cellH;
    const padL = colIdx === 1 ? 14 : 0;
    if (colIdx === 1) {
      drawRule(ctx, mx, my, mx, my + cellH);
    }
    if (rowIdx === 1 && colIdx === 0) {
      drawRule(ctx, rightX, my, rightX + rightW, my);
    }
    setFont(ctx, 500, 11, FONT_MONO);
    ctx.fillStyle = TE_CARD_PALETTE.muted;
    const mLbl = wrapPlainText(ctx, m.label.toUpperCase(), cellW - padL - 6, 1);
    ctx.fillText(mLbl[0] ?? m.label, mx + padL, my + 8);

    setFont(ctx, 700, 20, FONT_MONO);
    ctx.fillStyle = TE_CARD_PALETTE.ink;
    const mVal = wrapPlainText(ctx, m.value, cellW - padL - 6, 1);
    ctx.fillText(mVal[0] ?? m.value, mx + padL, my + 28);
  }

  ry += cellH * 2 + 8;
  drawRule(ctx, rightX, ry, rightX + rightW, ry);
  ry += 14;

  // Compact specs (up to 4)
  for (let i = 0; i < Math.min(4, card.specs.length); i += 1) {
    const spec = card.specs[i];
    setFont(ctx, 600, 11, FONT_MONO);
    ctx.fillStyle = TE_CARD_PALETTE.muted;
    const keyText = `${spec.label.toUpperCase()}:`;
    ctx.fillText(keyText, rightX, ry + 1);
    const keyW = Math.min(rightW * 0.42, ctx.measureText(keyText).width + 8);
    setFont(ctx, 500, 13, FONT_SANS);
    ctx.fillStyle = TE_CARD_PALETTE.ink;
    const valLine = wrapPlainText(ctx, spec.value, rightW - keyW, 1);
    ctx.fillText(valLine[0] ?? spec.value, rightX + keyW, ry);
    ry += 26;
  }

  // Right-bottom footer safe zone (QR + URL + optional Papr attribution)
  const qrSize = 72;
  const qrY = height - bottomSafe - qrSize;
  drawRule(ctx, rightX, qrY - 14, rightX + rightW, qrY - 14);
  drawQrToCanvas(
    ctx,
    card.sourceUrl || "https://papr.app",
    rightX,
    qrY,
    qrSize,
    {
      quietZone: 4,
      fg: TE_CARD_PALETTE.ink,
      bg: TE_CARD_PALETTE.qrBg,
    },
  );

  const infoX = rightX + qrSize + 14;
  const infoW = rightW - qrSize - 14;
  setFont(ctx, 500, 11, FONT_MONO);
  ctx.fillStyle = TE_CARD_PALETTE.muted;
  const urlLine = wrapPlainText(
    ctx,
    truncateDisplayUrl(card.sourceUrl, 34),
    infoW,
    1,
  );
  ctx.fillText(urlLine[0] ?? "papr.app", infoX, qrY + 8);

  if (showBrandFooter) {
    setFont(ctx, 700, 12, FONT_MONO);
    ctx.fillStyle = TE_CARD_PALETTE.ink;
    const brandLines = wrapPlainText(ctx, brandFooterText, infoW, 2);
    const afterBrand = drawPlainLines(
      ctx,
      brandLines,
      infoX,
      qrY + 28,
      16,
      TE_CARD_PALETTE.ink,
    );
    if (brandFooterSubtext && afterBrand <= qrY + qrSize - 8) {
      setFont(ctx, 400, 11, FONT_MONO);
      ctx.fillStyle = TE_CARD_PALETTE.muted;
      ctx.fillText(brandFooterSubtext, infoX, afterBrand + 2);
    }
  }
}

/**
 * Deterministically render an Article AI Info Card onto an HTMLCanvasElement
 * in Teenage Engineering paper-instrument style (`scale = 2` by default for
 * `@2x` retina PNG export).
 */
export function renderArticleInfoCardToCanvas(
  data: ArticleInfoCardData,
  options: ArticleInfoCardRenderOptions = {},
  targetCanvas?: HTMLCanvasElement,
): HTMLCanvasElement {
  const aspect = options.aspect ?? "1:1";
  const dims = getArticleInfoCardDimensions(aspect, options.scale ?? 2);
  const showBrandFooter = options.showBrandFooter !== false;
  const brandFooterText = stripEmoji(
    options.brandFooterText ?? DEFAULT_BRAND_FOOTER_TEXT,
  );
  const brandFooterSubtext = stripEmoji(
    options.brandFooterSubtext ?? DEFAULT_BRAND_FOOTER_SUBTEXT,
  );
  const card = normalizeArticleInfoCardData(data);

  const canvas = targetCanvas ?? document.createElement("canvas");
  canvas.width = dims.pixelWidth;
  canvas.height = dims.pixelHeight;

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("2D canvas context unavailable");
  }

  ctx.save();
  ctx.scale(dims.scale, dims.scale);

  // Solid warm-grey TE paper background (zero gradients, zero border-radius)
  ctx.fillStyle = TE_CARD_PALETTE.paper;
  ctx.fillRect(0, 0, dims.logicalWidth, dims.logicalHeight);

  if (aspect === "5:2") {
    renderWideCoverCard(
      ctx,
      card,
      dims.logicalWidth,
      dims.logicalHeight,
      showBrandFooter,
      brandFooterText,
      brandFooterSubtext,
    );
  } else {
    renderVerticalCard(
      ctx,
      card,
      dims.logicalWidth,
      dims.logicalHeight,
      aspect,
      showBrandFooter,
      brandFooterText,
      brandFooterSubtext,
    );
  }

  ctx.restore();
  return canvas;
}

/**
 * Render an Article AI Info Card and encode it as a `@2x` PNG `Blob`.
 */
export async function renderArticleInfoCardPngBlob(
  data: ArticleInfoCardData,
  options: ArticleInfoCardRenderOptions = {},
): Promise<Blob> {
  const canvas = renderArticleInfoCardToCanvas(data, options);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error("Failed to encode Article Info Card PNG blob"));
      }
    }, "image/png");
  });
}

// ─────────────────────────── Standalone HTML exporter ───────────────────────────

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderAccentSegmentsHtml(segments: readonly AccentSegment[]): string {
  return segments
    .map((seg) =>
      seg.accent
        ? `<span class="te-accent">${escapeHtml(seg.text)}</span>`
        : escapeHtml(seg.text),
    )
    .join("");
}

/**
 * Build a completely self-contained, zero-network-request, editable HTML file
 * representing the Article AI Info Card in Teenage Engineering paper-instrument
 * style, with inline offline SVG QR code and XSS-safe escaping.
 */
export function buildArticleInfoCardHtml(
  data: ArticleInfoCardData,
  options: ArticleInfoCardRenderOptions = {},
): string {
  const aspect = options.aspect ?? "1:1";
  const dims = getArticleInfoCardDimensions(aspect, options.scale ?? 2);
  const showBrandFooter = options.showBrandFooter !== false;
  const brandFooterText = stripEmoji(
    options.brandFooterText ?? DEFAULT_BRAND_FOOTER_TEXT,
  );
  const brandFooterSubtext = stripEmoji(
    options.brandFooterSubtext ?? DEFAULT_BRAND_FOOTER_SUBTEXT,
  );
  const card = normalizeArticleInfoCardData(data);

  const qrSize = aspect === "3:4" ? 88 : aspect === "5:2" ? 72 : 76;
  const qrSvg = renderQrSvg(card.sourceUrl || "https://papr.app", {
    size: qrSize,
    quietZone: 4,
    fg: TE_CARD_PALETTE.ink,
    bg: TE_CARD_PALETTE.qrBg,
  });

  const titleHtml = renderAccentSegmentsHtml(
    parseAccentSegments(card.title, 1),
  );
  const closerHtml = card.closer
    ? renderAccentSegmentsHtml(parseAccentSegments(card.closer, 1))
    : "";
  const plainTitle = stripAccentMarkers(card.title);
  const displayUrl = truncateDisplayUrl(
    card.sourceUrl,
    aspect === "5:2" ? 34 : 52,
  );

  const columnsHtml = card.columns
    .map(
      (col) => `
        <div class="te-col">
          <div class="te-col-idx">${escapeHtml(col.index)}</div>
          <div class="te-col-label" contenteditable="true">${escapeHtml(col.label)}</div>
          <p class="te-col-body" contenteditable="true">${escapeHtml(col.body)}</p>
        </div>`,
    )
    .join("");

  const metricsHtml = card.metrics
    .map(
      (m) => `
        <div class="te-metric">
          <div class="te-metric-label" contenteditable="true">${escapeHtml(m.label)}</div>
          <div class="te-metric-val" contenteditable="true">${escapeHtml(m.value)}</div>
        </div>`,
    )
    .join("");

  const specsHtml = card.specs
    .slice(0, aspect === "5:2" ? 4 : 6)
    .map(
      (s) => `
        <div class="te-spec-row">
          <span class="te-spec-key" contenteditable="true">${escapeHtml(s.label)}</span>
          <span class="te-spec-val" contenteditable="true">${escapeHtml(s.value)}</span>
        </div>`,
    )
    .join("");

  const brandFooterHtml = showBrandFooter
    ? `<div class="te-brand">
        <div class="te-brand-main" contenteditable="true">${escapeHtml(brandFooterText)}</div>
        ${
          brandFooterSubtext
            ? `<div class="te-brand-sub" contenteditable="true">${escapeHtml(brandFooterSubtext)}</div>`
            : ""
        }
      </div>`
    : `<div class="te-brand te-brand-hidden" aria-hidden="true"></div>`;

  const bodyMarkup =
    aspect === "5:2"
      ? `<article class="te-card te-card-wide" data-aspect="5:2" data-source-url="${escapeHtml(card.sourceUrl)}" data-show-brand-footer="${String(showBrandFooter)}">
          <div class="te-wide-left">
            <header class="te-head">
              <div class="te-meta-row">
                <span class="te-meta" contenteditable="true">${escapeHtml(card.topMeta)}</span>
                <span class="te-tag">TE-CARD // 5:2</span>
              </div>
              <h1 class="te-title" contenteditable="true">${titleHtml}</h1>
              <p class="te-lead" contenteditable="true">${escapeHtml(card.lead)}</p>
            </header>
            <section class="te-columns">${columnsHtml}</section>
            <section class="te-conclusion">
              <div class="te-claim-row">
                <span class="te-square" aria-hidden="true"></span>
                <div class="te-claim" contenteditable="true">${escapeHtml(card.claim)}</div>
              </div>
              ${closerHtml ? `<p class="te-closer" contenteditable="true">${closerHtml}</p>` : ""}
            </section>
          </div>
          <aside class="te-wide-right">
            <section class="te-metrics te-metrics-grid">${metricsHtml}</section>
            <section class="te-specs te-specs-single">${specsHtml}</section>
            <footer class="te-footer te-footer-wide">
              <div class="te-qr-wrap">${qrSvg}</div>
              <div class="te-footer-meta">
                <div class="te-url" title="${escapeHtml(card.sourceUrl)}">${escapeHtml(displayUrl)}</div>
                ${brandFooterHtml}
              </div>
            </footer>
          </aside>
        </article>`
      : `<article class="te-card te-card-vertical" data-aspect="${escapeHtml(aspect)}" data-source-url="${escapeHtml(card.sourceUrl)}" data-show-brand-footer="${String(showBrandFooter)}">
          <header class="te-head">
            <div class="te-meta-row">
              <span class="te-meta" contenteditable="true">${escapeHtml(card.topMeta)}</span>
              <span class="te-tag">TE-CARD // ${escapeHtml(aspect)}</span>
            </div>
            <h1 class="te-title" contenteditable="true">${titleHtml}</h1>
            <p class="te-lead" contenteditable="true">${escapeHtml(card.lead)}</p>
          </header>
          <section class="te-columns">${columnsHtml}</section>
          <section class="te-metrics">${metricsHtml}</section>
          <section class="te-specs">${specsHtml}</section>
          <section class="te-conclusion">
            <div class="te-claim-row">
              <span class="te-square" aria-hidden="true"></span>
              <div class="te-claim" contenteditable="true">${escapeHtml(card.claim)}</div>
            </div>
            ${closerHtml ? `<p class="te-closer" contenteditable="true">${closerHtml}</p>` : ""}
          </section>
          <footer class="te-footer">
            <div class="te-footer-left">
              <div class="te-qr-wrap">${qrSvg}</div>
              <div class="te-url-block">
                <div class="te-url-label">SOURCE QR // SCAN TO READ</div>
                <div class="te-url" title="${escapeHtml(card.sourceUrl)}">${escapeHtml(displayUrl)}</div>
              </div>
            </div>
            ${brandFooterHtml}
          </footer>
        </article>`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(plainTitle)} — Papr Info Card</title>
  <style>
    *, *::before, *::after {
      box-sizing: border-box;
      border-radius: 0;
      box-shadow: none;
    }
    html, body {
      margin: 0;
      padding: 0;
      background: ${TE_CARD_PALETTE.paper};
      color: ${TE_CARD_PALETTE.ink};
      font-family: ${FONT_SANS};
      -webkit-font-smoothing: antialiased;
    }
    body {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .te-card {
      width: ${dims.logicalWidth}px;
      height: ${dims.logicalHeight}px;
      background: ${TE_CARD_PALETTE.paper};
      color: ${TE_CARD_PALETTE.ink};
      border: 1px solid ${TE_CARD_PALETTE.rule};
      overflow: hidden;
    }
    .te-card-vertical {
      display: flex;
      flex-direction: column;
      padding: ${aspect === "3:4" ? "60px 64px 52px" : "52px 64px 52px"};
    }
    .te-card-wide {
      display: grid;
      grid-template-columns: 64% 36%;
      padding: 34px 48px 44px;
    }
    .te-wide-left {
      display: flex;
      flex-direction: column;
      padding-right: 24px;
      border-right: 1px solid ${TE_CARD_PALETTE.rule};
      min-width: 0;
    }
    .te-wide-right {
      display: flex;
      flex-direction: column;
      padding-left: 24px;
      min-width: 0;
    }
    .te-meta-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding-bottom: 14px;
      border-bottom: 1px solid ${TE_CARD_PALETTE.rule};
      font-family: ${FONT_MONO};
      font-size: 13px;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      color: ${TE_CARD_PALETTE.muted};
    }
    .te-title {
      margin: ${aspect === "5:2" ? "14px 0 8px" : "22px 0 14px"};
      font-size: ${aspect === "3:4" ? "46px" : aspect === "5:2" ? "34px" : "40px"};
      font-weight: 700;
      line-height: 1.16;
      letter-spacing: -0.02em;
    }
    .te-accent {
      color: ${TE_CARD_PALETTE.accent};
    }
    .te-lead {
      margin: 0 0 ${aspect === "5:2" ? "14px" : "22px"};
      font-size: ${aspect === "3:4" ? "20px" : aspect === "5:2" ? "15px" : "18px"};
      line-height: 1.48;
      color: ${TE_CARD_PALETTE.muted};
    }
    .te-columns {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      border-top: 1px solid ${TE_CARD_PALETTE.rule};
      flex: 1 1 auto;
      min-height: 0;
    }
    .te-col {
      padding: ${aspect === "5:2" ? "12px 14px 12px 0" : "20px 20px 18px 0"};
      min-width: 0;
    }
    .te-col + .te-col {
      padding-left: ${aspect === "5:2" ? "14px" : "20px"};
      border-left: 1px solid ${TE_CARD_PALETTE.rule};
    }
    .te-col:last-child {
      padding-right: 0;
    }
    .te-col-idx {
      font-family: ${FONT_MONO};
      font-size: 12px;
      font-weight: 600;
      color: ${TE_CARD_PALETTE.muted};
      font-variant-numeric: tabular-nums;
      margin-bottom: 6px;
    }
    .te-col-label {
      font-size: ${aspect === "5:2" ? "15px" : "19px"};
      font-weight: 700;
      line-height: 1.25;
      margin-bottom: 8px;
    }
    .te-col-body {
      margin: 0;
      font-size: ${aspect === "5:2" ? "13px" : "15px"};
      line-height: 1.5;
      color: ${TE_CARD_PALETTE.ink};
    }
    .te-metrics {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      border-top: 1px solid ${TE_CARD_PALETTE.rule};
    }
    .te-metrics-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      border-top: none;
    }
    .te-metric {
      padding: ${aspect === "5:2" ? "8px 10px 12px 0" : "16px 14px"};
      min-width: 0;
    }
    .te-card-vertical .te-metric:first-child {
      padding-left: 0;
    }
    .te-card-vertical .te-metric + .te-metric {
      border-left: 1px solid ${TE_CARD_PALETTE.rule};
    }
    .te-metrics-grid .te-metric:nth-child(even) {
      padding-left: 14px;
      border-left: 1px solid ${TE_CARD_PALETTE.rule};
    }
    .te-metrics-grid .te-metric:nth-child(n + 3) {
      border-top: 1px solid ${TE_CARD_PALETTE.rule};
    }
    .te-metric-label {
      font-family: ${FONT_MONO};
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: ${TE_CARD_PALETTE.muted};
      margin-bottom: 6px;
    }
    .te-metric-val {
      font-family: ${FONT_MONO};
      font-size: ${aspect === "3:4" ? "24px" : aspect === "5:2" ? "19px" : "22px"};
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      line-height: 1.2;
    }
    .te-specs {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px 32px;
      padding: 14px 0;
      border-top: 1px solid ${TE_CARD_PALETTE.rule};
    }
    .te-specs-single {
      grid-template-columns: 1fr;
      gap: 6px;
      padding: 12px 0;
      flex: 1 1 auto;
    }
    .te-spec-row {
      display: flex;
      align-items: baseline;
      gap: 10px;
      min-width: 0;
    }
    .te-spec-key {
      font-family: ${FONT_MONO};
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      color: ${TE_CARD_PALETTE.muted};
      flex-shrink: 0;
    }
    .te-spec-val {
      font-size: 13px;
      color: ${TE_CARD_PALETTE.ink};
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .te-conclusion {
      border-top: 1px solid ${TE_CARD_PALETTE.rule};
      padding: ${aspect === "5:2" ? "12px 0 0" : "18px 0"};
    }
    .te-claim-row {
      display: flex;
      align-items: flex-start;
      gap: 12px;
    }
    .te-square {
      width: 8px;
      height: 8px;
      background: ${TE_CARD_PALETTE.ink};
      flex-shrink: 0;
      margin-top: 8px;
    }
    .te-claim {
      font-size: ${aspect === "3:4" ? "20px" : aspect === "5:2" ? "15px" : "18px"};
      font-weight: 700;
      line-height: 1.38;
    }
    .te-closer {
      margin: 8px 0 0 20px;
      font-size: ${aspect === "3:4" ? "17px" : aspect === "5:2" ? "13px" : "15px"};
      line-height: 1.45;
      color: ${TE_CARD_PALETTE.ink};
    }
    .te-footer {
      border-top: 1px solid ${TE_CARD_PALETTE.rule};
      padding-top: 18px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 20px;
    }
    .te-footer-wide {
      padding-top: 14px;
      justify-content: flex-start;
      gap: 14px;
    }
    .te-footer-left {
      display: flex;
      align-items: center;
      gap: 16px;
      min-width: 0;
    }
    .te-qr-wrap {
      flex-shrink: 0;
      line-height: 0;
      border: 1px solid ${TE_CARD_PALETTE.rule};
    }
    .te-url-label {
      font-family: ${FONT_MONO};
      font-size: 11px;
      color: ${TE_CARD_PALETTE.muted};
      letter-spacing: 0.05em;
      margin-bottom: 4px;
    }
    .te-url {
      font-family: ${FONT_MONO};
      font-size: 12px;
      color: ${TE_CARD_PALETTE.ink};
      word-break: break-all;
    }
    .te-footer-meta {
      display: flex;
      flex-direction: column;
      gap: 6px;
      min-width: 0;
    }
    .te-brand {
      text-align: right;
      flex-shrink: 0;
    }
    .te-footer-wide .te-brand {
      text-align: left;
    }
    .te-brand-main {
      font-family: ${FONT_MONO};
      font-size: 13px;
      font-weight: 700;
      color: ${TE_CARD_PALETTE.ink};
    }
    .te-brand-sub {
      font-family: ${FONT_MONO};
      font-size: 11px;
      color: ${TE_CARD_PALETTE.muted};
      margin-top: 3px;
    }
    [contenteditable="true"]:focus {
      outline: 1px dashed ${TE_CARD_PALETTE.accent};
      outline-offset: 2px;
    }
  </style>
</head>
<body>
  ${bodyMarkup}
</body>
</html>
`;
}

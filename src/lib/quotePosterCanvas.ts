// Offline Canvas 2D quote poster renderer (2x retina PNG).
// Uses only locally bundled fonts (@fontsource-variable/newsreader,
// @fontsource-variable/inter-tight, @fontsource-variable/jetbrains-mono,
// @fontsource/atkinson-hyperlegible) and pure 2D drawing primitives so
// canvas export never triggers CORS tainting or network requests.

export type PosterStyleGroup = "paper" | "ink" | "botanical" | "mono";

export type PosterAspectRatio = "3:4" | "1:1" | "16:9";

export type PosterMotif =
  | "editorial-rule"
  | "corner-frame"
  | "quote-glyph"
  | "stripe-bar"
  | "grid-ledger"
  | "soft-band"
  | "stamp-border"
  | "minimal-line";

export interface PosterTemplate {
  id: string;
  name: string;
  group: PosterStyleGroup;
  bg: string;
  bgSecondary: string;
  surface: string;
  ink: string;
  muted: string;
  accent: string;
  rule: string;
  quoteFont: string;
  metaFont: string;
  quoteWeight: number;
  quoteItalic?: boolean;
  motif: PosterMotif;
}

export interface PosterAspectPreset {
  id: PosterAspectRatio;
  label: string;
  /** Logical CSS-pixel width (exported at 2x). */
  width: number;
  /** Logical CSS-pixel height (exported at 2x). */
  height: number;
}

export interface QuotePosterInput {
  quote: string;
  note?: string | null;
  articleTitle?: string | null;
  feedTitle?: string | null;
  publishedAt?: string | null;
}

export interface QuotePosterOptions {
  templateId: string;
  aspectRatio: PosterAspectRatio;
  showNote: boolean;
  scale?: number;
}

const FONT_SERIF =
  '"Newsreader Variable", "Newsreader", Georgia, "Songti SC", serif';
const FONT_UI =
  '"Inter Tight Variable", "Inter Tight", -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
const FONT_MONO =
  '"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, Menlo, monospace';
const FONT_HYPER =
  '"Atkinson Hyperlegible", "Inter Tight Variable", -apple-system, sans-serif';

export const POSTER_ASPECT_PRESETS: readonly PosterAspectPreset[] = [
  { id: "3:4", label: "3:4", width: 540, height: 720 },
  { id: "1:1", label: "1:1", width: 600, height: 600 },
  { id: "16:9", label: "16:9", width: 800, height: 450 },
];

export const POSTER_STYLE_GROUPS: readonly PosterStyleGroup[] = [
  "paper",
  "ink",
  "botanical",
  "mono",
];

/** 16 curated editorial poster templates across 4 visual style groups. */
export const POSTER_TEMPLATES: readonly PosterTemplate[] = [
  // ── Paper & Print ────────────────────────────────────────────
  {
    id: "warm-folio",
    name: "Warm Folio",
    group: "paper",
    bg: "#f6f2e9",
    bgSecondary: "#efe9dc",
    surface: "#fbf8f1",
    ink: "#1c1917",
    muted: "#6b655c",
    accent: "#b85536",
    rule: "#ddd5c6",
    quoteFont: FONT_SERIF,
    metaFont: FONT_UI,
    quoteWeight: 500,
    motif: "editorial-rule",
  },
  {
    id: "broadsheet",
    name: "Broadsheet",
    group: "paper",
    bg: "#f2efe8",
    bgSecondary: "#e8e3d8",
    surface: "#f8f5ef",
    ink: "#171614",
    muted: "#5f5b54",
    accent: "#2d4c68",
    rule: "#cfc9bc",
    quoteFont: FONT_SERIF,
    metaFont: FONT_MONO,
    quoteWeight: 500,
    motif: "corner-frame",
  },
  {
    id: "letterpress",
    name: "Letterpress",
    group: "paper",
    bg: "#faf6ee",
    bgSecondary: "#f2eadc",
    surface: "#fdfbf6",
    ink: "#231e19",
    muted: "#746a5d",
    accent: "#8f3d2e",
    rule: "#e0d6c4",
    quoteFont: FONT_SERIF,
    metaFont: FONT_UI,
    quoteWeight: 450,
    quoteItalic: true,
    motif: "quote-glyph",
  },
  {
    id: "vellum-card",
    name: "Vellum",
    group: "paper",
    bg: "#eeeae2",
    bgSecondary: "#e4dfd5",
    surface: "#f9f7f2",
    ink: "#1f1d1a",
    muted: "#6a655e",
    accent: "#9a6324",
    rule: "#d4cec2",
    quoteFont: FONT_HYPER,
    metaFont: FONT_UI,
    quoteWeight: 400,
    motif: "stamp-border",
  },

  // ── Dark Ink ────────────────────────────────────────────────
  {
    id: "midnight-press",
    name: "Midnight Press",
    group: "ink",
    bg: "#181715",
    bgSecondary: "#22201d",
    surface: "#201e1b",
    ink: "#f2ede3",
    muted: "#a59e92",
    accent: "#d97757",
    rule: "#35312c",
    quoteFont: FONT_SERIF,
    metaFont: FONT_UI,
    quoteWeight: 450,
    motif: "editorial-rule",
  },
  {
    id: "obsidian-slate",
    name: "Obsidian Slate",
    group: "ink",
    bg: "#12161d",
    bgSecondary: "#1a202b",
    surface: "#181e28",
    ink: "#eef1f6",
    muted: "#95a0b3",
    accent: "#6ea4d6",
    rule: "#2a3342",
    quoteFont: FONT_UI,
    metaFont: FONT_MONO,
    quoteWeight: 500,
    motif: "stripe-bar",
  },
  {
    id: "espresso-folio",
    name: "Espresso",
    group: "ink",
    bg: "#1e1815",
    bgSecondary: "#28201c",
    surface: "#261e1a",
    ink: "#f4ebe1",
    muted: "#b0a091",
    accent: "#d6945c",
    rule: "#3d312a",
    quoteFont: FONT_SERIF,
    metaFont: FONT_UI,
    quoteWeight: 450,
    quoteItalic: true,
    motif: "quote-glyph",
  },
  {
    id: "charcoal-night",
    name: "Charcoal",
    group: "ink",
    bg: "#1c1e1d",
    bgSecondary: "#252826",
    surface: "#222523",
    ink: "#ecefe9",
    muted: "#9ba39b",
    accent: "#88b48e",
    rule: "#343935",
    quoteFont: FONT_HYPER,
    metaFont: FONT_MONO,
    quoteWeight: 400,
    motif: "corner-frame",
  },

  // ── Botanical & Clay ────────────────────────────────────────
  {
    id: "terracotta-clay",
    name: "Terracotta",
    group: "botanical",
    bg: "#f5eae2",
    bgSecondary: "#ebd9cc",
    surface: "#fbf4ee",
    ink: "#2a1b14",
    muted: "#7c5c4c",
    accent: "#b94e30",
    rule: "#dec6b6",
    quoteFont: FONT_SERIF,
    metaFont: FONT_UI,
    quoteWeight: 500,
    motif: "soft-band",
  },
  {
    id: "sage-herbarium",
    name: "Sage Leaf",
    group: "botanical",
    bg: "#ebf0e8",
    bgSecondary: "#dfe7da",
    surface: "#f5f8f2",
    ink: "#1c261d",
    muted: "#576859",
    accent: "#3d6b47",
    rule: "#c8d5c3",
    quoteFont: FONT_SERIF,
    metaFont: FONT_UI,
    quoteWeight: 450,
    motif: "stamp-border",
  },
  {
    id: "indigo-wash",
    name: "Indigo Wash",
    group: "botanical",
    bg: "#e9eef4",
    bgSecondary: "#dce4ee",
    surface: "#f4f7fb",
    ink: "#16202e",
    muted: "#516278",
    accent: "#335c8d",
    rule: "#c5d1e0",
    quoteFont: FONT_UI,
    metaFont: FONT_UI,
    quoteWeight: 500,
    motif: "stripe-bar",
  },
  {
    id: "ochre-linen",
    name: "Ochre Linen",
    group: "botanical",
    bg: "#f6efe0",
    bgSecondary: "#ece1c9",
    surface: "#fcf8ef",
    ink: "#261f14",
    muted: "#76674e",
    accent: "#a6711e",
    rule: "#dfd1b5",
    quoteFont: FONT_SERIF,
    metaFont: FONT_MONO,
    quoteWeight: 500,
    motif: "editorial-rule",
  },

  // ── Mono & Technical ────────────────────────────────────────
  {
    id: "swiss-ledger",
    name: "Swiss Ledger",
    group: "mono",
    bg: "#f4f3ef",
    bgSecondary: "#e9e7e0",
    surface: "#faf9f6",
    ink: "#161615",
    muted: "#62605b",
    accent: "#c4452b",
    rule: "#d6d3ca",
    quoteFont: FONT_MONO,
    metaFont: FONT_MONO,
    quoteWeight: 450,
    motif: "grid-ledger",
  },
  {
    id: "blueprint-note",
    name: "Blueprint",
    group: "mono",
    bg: "#162436",
    bgSecondary: "#1c2f46",
    surface: "#1a2b40",
    ink: "#edf3fa",
    muted: "#95aecb",
    accent: "#72b4e8",
    rule: "#2c4461",
    quoteFont: FONT_MONO,
    metaFont: FONT_MONO,
    quoteWeight: 450,
    motif: "grid-ledger",
  },
  {
    id: "terminal-ink",
    name: "Terminal Ink",
    group: "mono",
    bg: "#151917",
    bgSecondary: "#1d2320",
    surface: "#1a201d",
    ink: "#e6efe9",
    muted: "#8ea195",
    accent: "#5fb882",
    rule: "#2b3630",
    quoteFont: FONT_MONO,
    metaFont: FONT_MONO,
    quoteWeight: 450,
    motif: "minimal-line",
  },
  {
    id: "minimal-frost",
    name: "Minimal Frost",
    group: "mono",
    bg: "#f3f5f7",
    bgSecondary: "#e8ecf0",
    surface: "#fafbfc",
    ink: "#181c20",
    muted: "#606a74",
    accent: "#3a5a78",
    rule: "#d4dce3",
    quoteFont: FONT_UI,
    metaFont: FONT_MONO,
    quoteWeight: 500,
    motif: "minimal-line",
  },
];

export function getPosterTemplate(id: string): PosterTemplate {
  return POSTER_TEMPLATES.find((t) => t.id === id) ?? POSTER_TEMPLATES[0];
}

export function getPosterAspectPreset(
  ratio: PosterAspectRatio,
): PosterAspectPreset {
  return (
    POSTER_ASPECT_PRESETS.find((p) => p.id === ratio) ??
    POSTER_ASPECT_PRESETS[0]
  );
}

/** Format ISO or YYYY-MM-DD timestamps compactly for poster attribution. */
export function formatPosterDate(raw?: string | null): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (iso) return iso[1];
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return trimmed.slice(0, 16);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function isCjkChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return (
    (code >= 0x3000 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

/** Wrap mixed Latin & CJK text cleanly to fit `maxWidth` in the given 2D context. */
export function wrapPosterText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const paragraphs = text.replace(/\r\n/g, "\n").split("\n");
  const lines: string[] = [];

  for (const rawPara of paragraphs) {
    const para = rawPara.trim();
    if (!para) {
      lines.push("");
      continue;
    }

    // Tokenize into CJK individual chars and Latin word/whitespace runs.
    const tokens: string[] = [];
    let buf = "";
    for (const ch of para) {
      if (isCjkChar(ch)) {
        if (buf) {
          tokens.push(buf);
          buf = "";
        }
        tokens.push(ch);
      } else if (/\s/.test(ch)) {
        if (buf) {
          tokens.push(buf);
          buf = "";
        }
        if (tokens.length > 0 && tokens[tokens.length - 1] !== " ") {
          tokens.push(" ");
        }
      } else {
        buf += ch;
      }
    }
    if (buf) tokens.push(buf);

    let current = "";
    for (const token of tokens) {
      if (!current && token === " ") continue;
      const candidate = current + token;
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
      } else {
        if (current) {
          lines.push(current.trimEnd());
          current = "";
        }
        if (token === " ") continue;
        if (ctx.measureText(token).width <= maxWidth) {
          current = token;
        } else {
          // Hard-break an overly long single word/URL even if it appeared mid-line.
          let chunk = "";
          for (const ch of token) {
            if (ctx.measureText(chunk + ch).width > maxWidth && chunk) {
              lines.push(chunk);
              chunk = ch;
            } else {
              chunk += ch;
            }
          }
          current = chunk;
        }
      }
    }
    if (current.trimEnd()) {
      lines.push(current.trimEnd());
    }
  }

  return lines.length > 0 ? lines : [""];
}

function appendEllipsisToFit(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string {
  const ellipsis = "…";
  if (maxWidth <= 0) return "";
  if (ctx.measureText(ellipsis).width > maxWidth) return "";
  const chars = Array.from(text.replace(/[….\s]+$/, ""));
  while (chars.length > 0) {
    const candidate = `${chars.join("").replace(/[….\s]+$/, "")}${ellipsis}`;
    if (ctx.measureText(candidate).width <= maxWidth) {
      return candidate;
    }
    chars.pop();
  }
  return ellipsis;
}

/** Truncate a single line of text with an ellipsis so it fits within `maxWidth`. */
export function truncatePosterLine(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string {
  if (maxWidth <= 0) return "";
  if (ctx.measureText(text).width <= maxWidth) return text;
  return appendEllipsisToFit(ctx, text, maxWidth);
}

function clampPosterLines(
  ctx: CanvasRenderingContext2D,
  lines: string[],
  maxLines: number,
  maxWidth: number,
): string[] {
  if (maxLines <= 0) return [];
  if (lines.length <= maxLines) return lines;
  const clamped = lines.slice(0, maxLines);
  clamped[clamped.length - 1] = appendEllipsisToFit(
    ctx,
    clamped[clamped.length - 1] ?? "",
    maxWidth,
  );
  return clamped;
}

/** Ensure bundled web fonts used by a poster template are loaded before drawing. */
export async function ensurePosterFontsLoaded(
  templateId: string,
): Promise<void> {
  if (typeof document === "undefined") return;
  const fontSet = document.fonts;
  if (!fontSet) return;

  const tpl = getPosterTemplate(templateId);
  const italicPrefix = tpl.quoteItalic ? "italic " : "";
  const specs = new Set<string>([
    `${italicPrefix}${tpl.quoteWeight} 24px ${tpl.quoteFont}`,
    `500 13px ${tpl.metaFont}`,
    `400 13px ${tpl.metaFont}`,
    `600 11px ${FONT_MONO}`,
  ]);
  if (tpl.motif === "quote-glyph") {
    specs.add(`600 96px ${FONT_SERIF}`);
  }

  try {
    if (typeof fontSet.load === "function") {
      await Promise.allSettled(Array.from(specs, (spec) => fontSet.load(spec)));
    }
    if (fontSet.ready) {
      await fontSet.ready;
    }
  } catch {
    // Gracefully fall back to available fonts if the Font Loading API rejects.
  }
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function drawMotif(
  ctx: CanvasRenderingContext2D,
  tpl: PosterTemplate,
  w: number,
  h: number,
  pad: number,
) {
  ctx.save();
  switch (tpl.motif) {
    case "editorial-rule": {
      ctx.fillStyle = tpl.surface;
      drawRoundedRect(
        ctx,
        pad * 0.45,
        pad * 0.45,
        w - pad * 0.9,
        h - pad * 0.9,
        10,
      );
      ctx.fill();
      ctx.strokeStyle = tpl.rule;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = tpl.accent;
      ctx.fillRect(pad, pad * 0.92, 36, 3);
      break;
    }
    case "corner-frame": {
      const m = pad * 0.55;
      const len = 24;
      ctx.strokeStyle = tpl.accent;
      ctx.lineWidth = 2;
      // Top-left
      ctx.beginPath();
      ctx.moveTo(m, m + len);
      ctx.lineTo(m, m);
      ctx.lineTo(m + len, m);
      // Top-right
      ctx.moveTo(w - m - len, m);
      ctx.lineTo(w - m, m);
      ctx.lineTo(w - m, m + len);
      // Bottom-left
      ctx.moveTo(m, h - m - len);
      ctx.lineTo(m, h - m);
      ctx.lineTo(m + len, h - m);
      // Bottom-right
      ctx.moveTo(w - m - len, h - m);
      ctx.lineTo(w - m, h - m);
      ctx.lineTo(w - m, h - m - len);
      ctx.stroke();
      break;
    }
    case "quote-glyph": {
      ctx.fillStyle = tpl.accent;
      ctx.globalAlpha = 0.22;
      ctx.font = `600 96px ${FONT_SERIF}`;
      ctx.textBaseline = "top";
      ctx.fillText("“", pad * 0.85, pad * 0.55);
      ctx.globalAlpha = 1;
      break;
    }
    case "stripe-bar": {
      ctx.fillStyle = tpl.accent;
      ctx.fillRect(0, 0, 10, h);
      ctx.fillStyle = tpl.surface;
      ctx.globalAlpha = 0.35;
      ctx.fillRect(10, 0, w - 10, h);
      ctx.globalAlpha = 1;
      break;
    }
    case "grid-ledger": {
      ctx.strokeStyle = tpl.rule;
      ctx.globalAlpha = 0.45;
      ctx.lineWidth = 1;
      const step = 32;
      for (let gx = step; gx < w; gx += step) {
        ctx.beginPath();
        ctx.moveTo(gx, 0);
        ctx.lineTo(gx, h);
        ctx.stroke();
      }
      for (let gy = step; gy < h; gy += step) {
        ctx.beginPath();
        ctx.moveTo(0, gy);
        ctx.lineTo(w, gy);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      ctx.strokeStyle = tpl.accent;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(pad * 0.5, pad * 0.5, w - pad, h - pad);
      break;
    }
    case "soft-band": {
      ctx.fillStyle = tpl.bgSecondary;
      ctx.fillRect(0, 0, w, pad * 0.72);
      ctx.fillRect(0, h - pad * 0.72, w, pad * 0.72);
      ctx.fillStyle = tpl.accent;
      ctx.fillRect(pad, pad * 0.72, 44, 3);
      break;
    }
    case "stamp-border": {
      ctx.strokeStyle = tpl.rule;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(pad * 0.48, pad * 0.48, w - pad * 0.96, h - pad * 0.96);
      ctx.strokeStyle = tpl.rule;
      ctx.lineWidth = 1;
      ctx.strokeRect(pad * 0.58, pad * 0.58, w - pad * 1.16, h - pad * 1.16);
      break;
    }
    case "minimal-line": {
      ctx.strokeStyle = tpl.accent;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(pad, pad * 0.85);
      ctx.lineTo(w - pad, pad * 0.85);
      ctx.stroke();
      break;
    }
  }
  ctx.restore();
}

/** Render a 2x (retina) offline quote poster onto `canvas`. */
export function renderQuotePoster(
  canvas: HTMLCanvasElement,
  input: QuotePosterInput,
  options: QuotePosterOptions,
): { width: number; height: number; template: PosterTemplate } {
  const tpl = getPosterTemplate(options.templateId);
  const preset = getPosterAspectPreset(options.aspectRatio);
  const scale = options.scale ?? 2;
  const w = preset.width;
  const h = preset.height;

  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return { width: canvas.width, height: canvas.height, template: tpl };
  }

  ctx.save();
  ctx.scale(scale, scale);

  // Subtle paper gradient background
  const grad = ctx.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, tpl.bg);
  grad.addColorStop(1, tpl.bgSecondary);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  const pad = options.aspectRatio === "16:9" ? 48 : 52;
  drawMotif(ctx, tpl, w, h, pad);

  const contentX = pad;
  const contentWidth = w - pad * 2;

  // Compute footer height first so quote + optional note fit comfortably above it.
  const dateText = formatPosterDate(input.publishedAt);
  const feedPart = input.feedTitle?.trim() || "";
  const metaLine = [feedPart, dateText].filter(Boolean).join(" · ");
  const titleText = input.articleTitle?.trim() || "";

  const titleMaxWidth = contentWidth - 64;
  ctx.font = `500 13px ${tpl.metaFont}`;
  const titleLines = titleText
    ? clampPosterLines(
        ctx,
        wrapPosterText(ctx, titleText, titleMaxWidth),
        2,
        titleMaxWidth,
      )
    : [];

  const footerHeight =
    20 +
    (titleLines.length > 0 ? titleLines.length * 18 + 4 : 0) +
    (metaLine ? 16 : 0);
  const footerTop = h - pad - footerHeight;

  const trimmedNote = options.showNote ? (input.note?.trim() ?? "") : "";
  const quoteText = input.quote.trim() || "—";

  // Pre-compute optional note lines and exact rendered height so quote sizing reserves enough room.
  const noteMaxWidth = contentWidth - 20;
  let noteLines: string[] = [];
  if (trimmedNote) {
    ctx.font = `400 13px ${tpl.metaFont}`;
    noteLines = clampPosterLines(
      ctx,
      wrapPosterText(ctx, trimmedNote, noteMaxWidth),
      4,
      noteMaxWidth,
    );
  }
  const noteGap = noteLines.length > 0 ? 16 : 0;
  const noteBoxH = noteLines.length > 0 ? noteLines.length * 19 + 14 : 0;
  const noteBlockH = noteGap + noteBoxH;

  // Adaptive quote typography based on length and aspect ratio.
  const topAnchor = pad + (options.aspectRatio === "16:9" ? 26 : 44);
  const availableBodyH = Math.max(0, footerTop - topAnchor - 20);

  let fontSize = options.aspectRatio === "16:9" ? 25 : 27;
  if (quoteText.length > 260) fontSize = 18;
  else if (quoteText.length > 180) fontSize = 20;
  else if (quoteText.length > 110) fontSize = 23;

  const italicPrefix = tpl.quoteItalic ? "italic " : "";
  const minQuoteFontSize = 14;
  let quoteLines: string[] = [];
  let lineHeight = Math.round(fontSize * 1.5);

  while (fontSize >= minQuoteFontSize) {
    ctx.font = `${italicPrefix}${tpl.quoteWeight} ${fontSize}px ${tpl.quoteFont}`;
    lineHeight = Math.round(fontSize * 1.5);
    quoteLines = wrapPosterText(ctx, quoteText, contentWidth);

    if (
      quoteLines.length * lineHeight + noteBlockH <= availableBodyH ||
      fontSize === minQuoteFontSize
    ) {
      break;
    }
    fontSize -= 1;
  }

  // Clamp overflow lines with ellipsis if an exceptionally long quote still exceeds height.
  const maxQuoteLines = Math.max(
    0,
    Math.floor((availableBodyH - noteBlockH) / lineHeight),
  );
  if (quoteLines.length > maxQuoteLines) {
    ctx.font = `${italicPrefix}${tpl.quoteWeight} ${fontSize}px ${tpl.quoteFont}`;
    quoteLines = clampPosterLines(ctx, quoteLines, maxQuoteLines, contentWidth);
  }

  // Vertically balance quote + note within the reading zone.
  const totalBlockH = quoteLines.length * lineHeight + noteBlockH;
  const startY =
    topAnchor + Math.max(0, Math.floor((availableBodyH - totalBlockH) * 0.42));

  // Draw quote text
  ctx.fillStyle = tpl.ink;
  ctx.font = `${italicPrefix}${tpl.quoteWeight} ${fontSize}px ${tpl.quoteFont}`;
  ctx.textBaseline = "top";
  let y = startY;
  for (const line of quoteLines) {
    ctx.fillText(line, contentX, y);
    y += lineHeight;
  }

  // Draw optional personal note callout
  if (noteLines.length > 0) {
    const noteY = y + noteGap;
    ctx.fillStyle = tpl.accent;
    ctx.fillRect(contentX, noteY, 3, noteBoxH);

    ctx.fillStyle = tpl.muted;
    ctx.font = `400 13px ${tpl.metaFont}`;
    let ny = noteY + 6;
    for (const line of noteLines) {
      ctx.fillText(line, contentX + 14, ny);
      ny += 19;
    }
  }

  // Draw attribution divider & metadata
  ctx.strokeStyle = tpl.rule;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(contentX, footerTop);
  ctx.lineTo(w - pad, footerTop);
  ctx.stroke();

  // Measure Papr colophon first so metaLine can reserve space when no title is shown.
  const brand = "PAPR";
  ctx.font = `600 11px ${FONT_MONO}`;
  const bw = ctx.measureText(brand).width;

  let fy = footerTop + 14;
  if (titleLines.length > 0) {
    ctx.fillStyle = tpl.ink;
    ctx.font = `500 13px ${tpl.metaFont}`;
    for (const tl of titleLines) {
      ctx.fillText(tl, contentX, fy);
      fy += 18;
    }
    fy += 2;
  }
  if (metaLine) {
    ctx.fillStyle = tpl.muted;
    ctx.font = `400 11.5px ${tpl.metaFont}`;
    const metaMaxWidth =
      titleLines.length > 0
        ? contentWidth
        : Math.max(0, contentWidth - Math.max(64, Math.ceil(bw) + 16));
    ctx.fillText(truncatePosterLine(ctx, metaLine, metaMaxWidth), contentX, fy);
  }

  // Subtle Papr colophon on bottom-right
  ctx.fillStyle = tpl.accent;
  ctx.font = `600 11px ${FONT_MONO}`;
  ctx.fillText(brand, w - pad - bw, footerTop + 15);

  ctx.restore();
  return { width: canvas.width, height: canvas.height, template: tpl };
}

/** Convert a rendered poster canvas into a PNG Blob. */
export function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    if (typeof canvas.toBlob === "function") {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Failed to encode PNG image"));
      }, "image/png");
      return;
    }
    // Fallback for test environments without toBlob
    const dataUrl = canvas.toDataURL("image/png");
    const base64 = dataUrl.split(",")[1] ?? "";
    const binary = atob(base64);
    const arr = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) arr[i] = binary.charCodeAt(i);
    resolve(new Blob([arr], { type: "image/png" }));
  });
}

/** Convert a rendered poster canvas into raw PNG bytes for Rust save_binary_file. */
export async function canvasToPngBytes(
  canvas: HTMLCanvasElement,
): Promise<Uint8Array> {
  const blob = await canvasToPngBlob(canvas);
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  const dataUrl = canvas.toDataURL("image/png");
  const base64 = dataUrl.split(",")[1] ?? "";
  const binary = atob(base64);
  const arr = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) arr[i] = binary.charCodeAt(i);
  return arr;
}

/** Build a clean default `.png` filename for a quote poster. */
export function defaultPosterFilename(
  articleTitle?: string | null,
  templateId?: string,
): string {
  const base = (articleTitle || "papr-quote")
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 48);
  const suffix = templateId ? `-${templateId}` : "";
  return `${base || "papr-quote"}${suffix}.png`;
}

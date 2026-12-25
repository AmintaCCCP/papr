#!/usr/bin/env node
// Zero-dependency design-token integrity check.
//
// Enforces:
// 1. Every `var(--*)` reference in `src/**/*.css` and `src/**/*.{ts,tsx}`
//    resolves to a CSS custom property declared in `src/**/*.css` (with
//    `src/styles.css` remaining self-contained) or an allowlisted runtime
//    variable set dynamically by `src/App.tsx` or `src/components/Reader.tsx`.
// 2. No hardcoded `#fff` / `#ffffff` or raw hex color literals outside theme
//    definition blocks in `src/**/*.css`.
// 3. No hardcoded `#fff` / `#ffffff` or raw hex color literals in
//    `src/**/*.{ts,tsx}` outside explicitly allowlisted palette, brand-badge,
//    QR quiet-zone, or boot-fallback locations.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STYLES_PATH = path.join(ROOT, "src/styles.css");
const SRC_DIR = path.join(ROOT, "src");

// Valid CSS hex color lengths: #RGB, #RGBA, #RRGGBB, #RRGGBBAA. Requiring a
// valid length avoids flagging non-color hash fragments such as `#12345`.
const HEX_COLOR_PATTERN =
  "#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\\b";

// Runtime CSS custom properties written dynamically via `style.setProperty`
// or inline style objects in `src/App.tsx` and `src/components/Reader.tsx`.
const RUNTIME_VARS = new Set([
  "--accent",
  "--accent-soft",
  "--accent-ink",
  "--reader-font",
  "--reader-font-adjust",
  "--reader-size",
  "--reader-leading",
  "--reader-width",
  "--reader-paragraph-gap",
  "--reader-letter-spacing",
  "--reader-align",
  "--reader-hyphens",
  "--col-sidebar",
  "--col-list",
  "--col-ai-chat",
  "--tag-c",
]);

// Files that legitimately store raw hex color tables (palette definitions,
// QR quiet zone, standalone export card canvas/SVG, deterministic feed avatars,
// third-party brand logos).
// `#fff` / `#ffffff` is still forbidden in every file except `src/App.tsx`
// (palette surface definitions), `src/themes.ts`, `src/lib/qrcode.ts` and
// `src/lib/offlineQrCode.ts` (QR quiet zone), and `src/lib/articleInfoCard.ts`
// (standalone Teenage Engineering paper-instrument card export + QR quiet zone).
const RAW_HEX_ALLOWLIST = new Set([
  "src/App.tsx",
  "src/themes.ts",
  "src/lib/qrcode.ts",
  "src/lib/offlineQrCode.ts",
  "src/lib/articleInfoCard.ts",
  "src/lib/feedMeta.ts",
  "src/lib/integrations.ts",
  "src/lib/parsers.ts",
  "src/lib/quotePosterCanvas.ts",
]);

const WHITE_HEX_ALLOWLIST = new Set([
  "src/App.tsx",
  "src/themes.ts",
  "src/lib/qrcode.ts",
  "src/lib/offlineQrCode.ts",
  "src/lib/articleInfoCard.ts",
]);

// Third-party brand logo badge hex colors in SettingsDialog.tsx (Feedly,
// Inoreader, FreshRSS, Miniflux, RSSHub) — never `#fff` or semantic status colors.
const SETTINGS_BRAND_HEX = new Set([
  "#2bb24c",
  "#1976d2",
  "#0089e0",
  "#1f7aec",
  "#4a4a4a",
  "#f1471d",
]);

// ErrorBoundary keeps boot-safety fallbacks inside `var(--token, #...)`.
const ERROR_BOUNDARY_PATH = "src/components/ErrorBoundary.tsx";
const ERROR_BOUNDARY_FALLBACK_RE = new RegExp(
  `var\\(\\s*--[a-zA-Z0-9-]+\\s*,\\s*${HEX_COLOR_PATTERN}\\s*\\)`,
  "g",
);

/** Strip CSS comments while keeping newlines intact for accurate line numbers. */
function stripCssComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) =>
    match.replace(/[^\n]/g, " "),
  );
}

function blankNonNewlines(text) {
  return text.replace(/[^\n]/g, " ");
}

// Keywords after which a `/` starts a regex literal rather than division.
const REGEX_PREFIX_KEYWORDS = new Set([
  "await",
  "case",
  "delete",
  "do",
  "else",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);

// Punctuation after which a `/` can start a regex literal.
const REGEX_PREFIX_CHARS = new Set([
  "(",
  "{",
  "[",
  ",",
  ";",
  ":",
  "=",
  "!",
  "?",
  "&",
  "|",
  "+",
  "-",
  "*",
  "%",
  "^",
  "~",
  ">",
  "}",
]);

function canStartRegex(lastSignificant, lastWord) {
  if (!lastSignificant) return true;
  if (lastWord && REGEX_PREFIX_KEYWORDS.has(lastWord)) return true;
  return REGEX_PREFIX_CHARS.has(lastSignificant);
}

function isIdentifierChar(ch) {
  return /[A-Za-z0-9_$]/.test(ch);
}

/**
 * Strip JS/TS comments while keeping newlines and column offsets intact.
 *
 * Handles line/block comments, single/double quoted strings (which cannot span
 * raw newlines), template literals with nested `${...}` expressions, and regex
 * literals so comment-like sequences inside them are never treated as comments
 * (and quotes inside regex literals cannot open a phantom string).
 */
function stripTsComments(source) {
  const out = [];
  const n = source.length;
  let i = 0;
  // Stack of lexical modes. Code modes track brace depth so the `}` closing a
  // `${...}` template interpolation can be distinguished from object braces.
  const modes = [{ kind: "code", braceDepth: 0 }];
  let lastSignificant = "";
  let lastWord = "";

  const markValue = () => {
    lastSignificant = ")";
    lastWord = "";
  };

  while (i < n) {
    const mode = modes[modes.length - 1];

    if (mode.kind === "template") {
      const ch = source[i];
      if (ch === "\\") {
        const end = Math.min(n, i + 2);
        out.push(source.slice(i, end));
        i = end;
        continue;
      }
      if (ch === "`") {
        out.push(ch);
        i += 1;
        modes.pop();
        markValue();
        continue;
      }
      if (ch === "$" && source[i + 1] === "{") {
        out.push("${");
        i += 2;
        modes.push({ kind: "code", braceDepth: 0 });
        lastSignificant = "";
        lastWord = "";
        continue;
      }
      out.push(ch);
      i += 1;
      continue;
    }

    const ch = source[i];

    if (ch === "/" && source[i + 1] === "/") {
      let j = i + 2;
      while (j < n && source[j] !== "\n") j += 1;
      out.push(" ".repeat(j - i));
      i = j;
      continue;
    }

    if (ch === "/" && source[i + 1] === "*") {
      let j = i + 2;
      while (j < n && !(source[j] === "*" && source[j + 1] === "/")) j += 1;
      const end = j < n ? j + 2 : n;
      out.push(blankNonNewlines(source.slice(i, end)));
      i = end;
      continue;
    }

    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < n) {
        const c = source[j];
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === ch) {
          j += 1;
          break;
        }
        // A raw newline cannot appear inside a JS string; stopping here keeps
        // apostrophes in JSX text from swallowing the rest of the file/line.
        if (c === "\n") break;
        j += 1;
      }
      out.push(source.slice(i, j));
      i = j;
      markValue();
      continue;
    }

    if (ch === "`") {
      out.push(ch);
      i += 1;
      modes.push({ kind: "template" });
      continue;
    }

    if (ch === "/") {
      if (canStartRegex(lastSignificant, lastWord)) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < n) {
          const c = source[j];
          if (c === "\n") break;
          if (c === "\\") {
            j += 2;
            continue;
          }
          if (c === "[") inClass = true;
          else if (c === "]") inClass = false;
          else if (c === "/" && !inClass) {
            j += 1;
            closed = true;
            break;
          }
          j += 1;
        }
        if (closed) {
          while (j < n && /[A-Za-z]/.test(source[j])) j += 1;
          out.push(source.slice(i, j));
          i = j;
          markValue();
          continue;
        }
      }
      out.push(ch);
      i += 1;
      lastSignificant = "/";
      lastWord = "";
      continue;
    }

    if (ch === "{") {
      mode.braceDepth += 1;
      out.push(ch);
      i += 1;
      lastSignificant = "{";
      lastWord = "";
      continue;
    }

    if (ch === "}") {
      if (mode.braceDepth > 0) {
        mode.braceDepth -= 1;
        out.push(ch);
        i += 1;
        lastSignificant = "}";
        lastWord = "";
        continue;
      }
      if (modes.length > 1 && modes[modes.length - 2].kind === "template") {
        modes.pop();
        out.push(ch);
        i += 1;
        continue;
      }
      out.push(ch);
      i += 1;
      lastSignificant = "}";
      lastWord = "";
      continue;
    }

    if (/\s/.test(ch)) {
      out.push(ch);
      i += 1;
      continue;
    }

    if (isIdentifierChar(ch)) {
      let j = i + 1;
      while (j < n && isIdentifierChar(source[j])) j += 1;
      const word = source.slice(i, j);
      out.push(word);
      i = j;
      lastSignificant = word[word.length - 1];
      lastWord = word;
      continue;
    }

    out.push(ch);
    i += 1;
    lastSignificant = ch;
    lastWord = "";
  }

  return out.join("");
}

/** Theme-root attributes whose value-constrained blocks may declare raw colour
 *  tokens (`[data-mode="dark"]`, `[data-palette="paper"]`, the E-Ink overlay's
 *  `[data-eink-ambient="sunlight"]`, …). Anything else outside these roots must
 *  go through `var(--token)`. */
const THEME_ROOT_ATTRS = "mode|palette|density|eink|eink-ambient";

/** Return true if a CSS selector targets only theme/mode/palette/density/eink
 *  token roots. */
function isThemeDefinitionSelector(selector) {
  const parts = selector
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return false;
  return parts.every((part) =>
    new RegExp(
      `^(?::root|\\[data-(?:${THEME_ROOT_ATTRS})=["'][^"']+["']\\])+$`,
    ).test(part),
  );
}

/**
 * Find character ranges of theme/token definition blocks in `src/styles.css`.
 * Returns sorted `[start, end)` offsets into the comment-stripped CSS, where
 * `{` is at `start - 1` and `}` is at `end`. Character ranges (not whole lines)
 * keep a non-theme rule sharing a line with a theme block from slipping through.
 */
function findThemeDefinitionRanges(cleanCss) {
  const ranges = [];
  const stack = [];
  let selectorBuf = "";

  const flushUnclosed = () => {
    for (const entry of stack) {
      if (entry.isTheme) ranges.push([entry.start, cleanCss.length]);
    }
    stack.length = 0;
  };

  for (let i = 0; i < cleanCss.length; i += 1) {
    const ch = cleanCss[i];
    if (ch === ";") {
      // End of an at-rule statement (e.g. `@import ...;`) — discard the
      // prelude so the next selector starts clean.
      selectorBuf = "";
      continue;
    }
    if (ch === "{") {
      const selector = selectorBuf.trim();
      stack.push({
        isTheme: isThemeDefinitionSelector(selector),
        start: i + 1,
      });
      selectorBuf = "";
      continue;
    }
    if (ch === "}") {
      const entry = stack.pop();
      if (entry?.isTheme) ranges.push([entry.start, i]);
      selectorBuf = "";
      continue;
    }
    selectorBuf += ch;
  }
  if (stack.length > 0) flushUnclosed();

  return ranges.sort((a, b) => a[0] - b[0]);
}

function isIndexInRanges(ranges, index) {
  for (const [start, end] of ranges) {
    if (index >= start && index < end) return true;
    if (index < start) break;
  }
  return false;
}

function lineLocator(source) {
  const lineStarts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === "\n") lineStarts.push(i + 1);
  }
  return (index) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (lineStarts[mid] <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

function hexMatches(text) {
  return text.matchAll(new RegExp(HEX_COLOR_PATTERN, "g"));
}

function isWhiteHex(lower) {
  return lower === "#fff" || lower === "#ffffff";
}

function toPosixPath(filePath) {
  return filePath.split(path.sep).join("/");
}

function normalizePathForComparison(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function walkCssFiles(dir, excludePath) {
  const excluded = excludePath ? normalizePathForComparison(excludePath) : null;
  const out = [];
  const visit = (currentDir) => {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const full = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (
        entry.name.endsWith(".css") &&
        (entry.isFile() ||
          (entry.isSymbolicLink() &&
            fs.statSync(full, { throwIfNoEntry: false })?.isFile() === true))
      ) {
        if (excluded && normalizePathForComparison(full) === excluded) {
          continue;
        }
        out.push(full);
      }
    }
  };
  visit(dir);
  return out.sort((a, b) => {
    const pa = toPosixPath(a);
    const pb = toPosixPath(b);
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  });
}

function walkSourceFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSourceFiles(full));
    } else if (
      /\.(?:ts|tsx)$/.test(entry.name) &&
      // Test files are excluded on purpose: their fixtures assert the very
      // literals this check forbids in shipped UI code.
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".test.tsx")
    ) {
      out.push(full);
    }
  }
  return out.sort();
}

export function analyzeDesignTokens({
  css,
  cssPath = "src/styles.css",
  extraStyles = [],
  files,
}) {
  const errors = [];

  const stylesheets = [
    { path: cssPath, clean: stripCssComments(css) },
    ...extraStyles.map((s) => ({
      path: s.cssPath,
      clean: stripCssComments(s.css),
    })),
  ];

  // 1. Collect all declared CSS custom properties. Only match actual
  // declaration positions (start of file, after `{` or `;`) so BEM-style
  // selectors like `.foo--bar:hover` cannot masquerade as tokens.
  //
  // The base stylesheet must stay self-contained: a `var()` there may only rely
  // on tokens it declares itself. Otherwise a token defined solely inside a
  // curated `[data-palette]` block would pass the check yet be undefined for the
  // classic palettes. Extra stylesheets may draw on the base tokens too, so they
  // resolve against the union.
  const baseVars = new Set();
  for (const match of stylesheets[0].clean.matchAll(
    /(?:^|[;{])\s*(--[a-zA-Z0-9-]+)\s*:/g,
  )) {
    baseVars.add(match[1]);
  }
  const declaredVars = new Set(baseVars);
  for (const sheet of stylesheets.slice(1)) {
    for (const match of sheet.clean.matchAll(
      /(?:^|[;{])\s*(--[a-zA-Z0-9-]+)\s*:/g,
    )) {
      declaredVars.add(match[1]);
    }
  }

  // 2. Check each stylesheet for undefined var(--*) and disallowed hex literals
  for (const sheet of stylesheets) {
    const themeRanges = findThemeDefinitionRanges(sheet.clean);
    const cssLineAt = lineLocator(sheet.clean);
    const sheetVars = sheet.path === cssPath ? baseVars : declaredVars;

    for (const match of sheet.clean.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)/g)) {
      const name = match[1];
      if (!sheetVars.has(name) && !RUNTIME_VARS.has(name)) {
        errors.push(
          `${sheet.path}:${cssLineAt(match.index)}: undefined CSS custom property ${name}`,
        );
      }
    }
    for (const match of hexMatches(sheet.clean)) {
      if (isIndexInRanges(themeRanges, match.index)) continue;
      const hex = match[0];
      const lower = hex.toLowerCase();
      const lineNo = cssLineAt(match.index);
      if (isWhiteHex(lower)) {
        errors.push(
          `${sheet.path}:${lineNo}: hardcoded ${hex} outside theme definitions (use var(--on-accent) or var(--favicon-surface))`,
        );
      } else {
        errors.push(
          `${sheet.path}:${lineNo}: hardcoded hex color ${hex} outside theme definitions`,
        );
      }
    }
  }

  // 3. Check src/**/*.{ts,tsx} for undefined var(--*) and disallowed hex literals
  for (const { rel, content } of files) {
    const clean = stripTsComments(content);
    const lineAt = lineLocator(clean);

    for (const match of clean.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)/g)) {
      const name = match[1];
      if (!declaredVars.has(name) && !RUNTIME_VARS.has(name)) {
        errors.push(
          `${rel}:${lineAt(match.index)}: undefined CSS custom property ${name}`,
        );
      }
    }

    // ErrorBoundary may use hex values only as `var(--token, #...)` fallbacks.
    const fallbackRanges = [];
    if (rel === ERROR_BOUNDARY_PATH) {
      for (const match of clean.matchAll(ERROR_BOUNDARY_FALLBACK_RE)) {
        fallbackRanges.push([match.index, match.index + match[0].length]);
      }
    }

    for (const match of hexMatches(clean)) {
      const hex = match[0];
      const lower = hex.toLowerCase();
      const lineNo = lineAt(match.index);

      if (isWhiteHex(lower)) {
        if (!WHITE_HEX_ALLOWLIST.has(rel)) {
          errors.push(
            `${rel}:${lineNo}: hardcoded ${hex} outside theme definitions (use var(--on-accent) or var(--favicon-surface))`,
          );
        }
        continue;
      }

      if (RAW_HEX_ALLOWLIST.has(rel)) continue;

      if (
        rel === ERROR_BOUNDARY_PATH &&
        isIndexInRanges(fallbackRanges, match.index)
      ) {
        continue;
      }

      // SettingsDialog keeps fixed third-party brand logo backgrounds.
      if (
        rel === "src/components/SettingsDialog.tsx" &&
        SETTINGS_BRAND_HEX.has(lower)
      ) {
        continue;
      }

      errors.push(
        `${rel}:${lineNo}: hardcoded hex color ${hex} outside theme definitions`,
      );
    }
  }

  return {
    declaredCount: declaredVars.size,
    runtimeCount: RUNTIME_VARS.size,
    checkedStylesheets: stylesheets.map((sheet) => sheet.path),
    errors,
  };
}

export function checkDesignTokens({
  stylesPath = STYLES_PATH,
  extraStylesPaths,
  srcDir = SRC_DIR,
} = {}) {
  const resolvedExtraStylesPaths =
    extraStylesPaths === undefined
      ? walkCssFiles(srcDir, stylesPath)
      : extraStylesPaths;
  const css = fs.readFileSync(stylesPath, "utf8");
  const cssPath = toPosixPath(path.relative(ROOT, stylesPath));
  const extraStyles = resolvedExtraStylesPaths
    .filter((p) => fs.existsSync(p))
    .map((p) => ({
      css: fs.readFileSync(p, "utf8"),
      cssPath: toPosixPath(path.relative(ROOT, p)),
    }));
  const files = walkSourceFiles(srcDir).map((filePath) => ({
    rel: toPosixPath(path.relative(ROOT, filePath)),
    content: fs.readFileSync(filePath, "utf8"),
  }));
  return analyzeDesignTokens({ css, cssPath, extraStyles, files });
}

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  return (
    normalizePathForComparison(process.argv[1]) ===
    normalizePathForComparison(fileURLToPath(import.meta.url))
  );
}

if (isDirectInvocation()) {
  const result = checkDesignTokens();
  if (result.errors.length > 0) {
    console.error("Design token check failed:\n");
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    console.error(`\nFound ${result.errors.length} violation(s).`);
    process.exit(1);
  }
  console.log(
    `Design token check passed (${result.declaredCount} CSS tokens + ${result.runtimeCount} runtime tokens verified).`,
  );
}

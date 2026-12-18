#!/usr/bin/env node
// Zero-dependency design-token integrity check.
//
// Enforces:
// 1. Every `var(--*)` reference in `src/styles.css` and `src/**/*.{ts,tsx}`
//    resolves to a CSS custom property declared in `src/styles.css` or an
//    allowlisted runtime variable set dynamically by `src/App.tsx` or
//    `src/components/Reader.tsx`.
// 2. No hardcoded `#fff` / `#ffffff` or raw hex color literals outside theme
//    definition blocks in `src/styles.css`.
// 3. No hardcoded `#fff` / `#ffffff` or raw hex color literals in
//    `src/**/*.{ts,tsx}` outside explicitly allowlisted palette, brand-badge,
//    QR quiet-zone, or boot-fallback locations.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STYLES_PATH = path.join(ROOT, "src/styles.css");
const SRC_DIR = path.join(ROOT, "src");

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
  "--col-sidebar",
  "--col-list",
  "--col-ai-chat",
  "--tag-c",
]);

// Files that legitimately store raw hex color tables (palette definitions,
// QR quiet zone, deterministic feed avatars, third-party brand logos).
// `#fff` / `#ffffff` is still forbidden in every file except `src/App.tsx`
// (palette surface definitions) and `src/lib/qrcode.ts` (QR quiet zone).
const RAW_HEX_ALLOWLIST = new Set([
  "src/App.tsx",
  "src/lib/qrcode.ts",
  "src/lib/feedMeta.ts",
  "src/lib/integrations.ts",
  "src/lib/parsers.ts",
]);

const WHITE_HEX_ALLOWLIST = new Set(["src/App.tsx", "src/lib/qrcode.ts"]);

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

/** Strip CSS comments while keeping newlines intact for accurate line numbers. */
function stripCssComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) =>
    match.replace(/[^\n]/g, " "),
  );
}

/** Strip JS/TS comments while keeping newlines intact for accurate line numbers. */
function stripTsComments(source) {
  return source.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (match, str) => {
      if (str !== undefined) return str;
      return match.replace(/[^\n]/g, " ");
    },
  );
}

/** Return true if a CSS selector targets only theme/mode/palette/density token roots. */
function isThemeDefinitionSelector(selector) {
  const parts = selector
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return false;
  return parts.every((part) =>
    /^(?::root|\[data-(?:mode|palette|density)=["'][^"']+["']\])+$/.test(part),
  );
}

/**
 * Parse top-level CSS blocks in `src/styles.css` and return the set of 1-based
 * line numbers that sit inside theme/token definition blocks.
 */
function findThemeDefinitionLines(cleanCss) {
  const themeLines = new Set();
  let depth = 0;
  let selectorBuf = "";
  let inThemeBlock = false;
  let line = 1;

  for (let i = 0; i < cleanCss.length; i++) {
    const ch = cleanCss[i];
    if (ch === "\n") {
      line += 1;
      if (inThemeBlock) themeLines.add(line);
      continue;
    }
    if (ch === "{") {
      if (depth === 0) {
        inThemeBlock = isThemeDefinitionSelector(selectorBuf.trim());
        if (inThemeBlock) themeLines.add(line);
        selectorBuf = "";
      }
      depth += 1;
    } else if (ch === "}") {
      depth = Math.max(0, depth - 1);
      if (depth === 0) {
        inThemeBlock = false;
        selectorBuf = "";
      }
    } else if (depth === 0) {
      selectorBuf += ch;
    } else if (inThemeBlock) {
      themeLines.add(line);
    }
  }
  return themeLines;
}

function walkSourceFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSourceFiles(full));
    } else if (
      /\.(?:ts|tsx)$/.test(entry.name) &&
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
  files,
}) {
  const errors = [];

  const cleanCss = stripCssComments(css);
  const themeLines = findThemeDefinitionLines(cleanCss);

  // 1. Collect all declared CSS custom properties from styles.css
  const declaredVars = new Set();
  for (const match of cleanCss.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) {
    declaredVars.add(match[1]);
  }

  // 2. Check styles.css for undefined var(--*) and disallowed hex literals
  const cssLines = cleanCss.split("\n");
  cssLines.forEach((text, index) => {
    const lineNo = index + 1;
    for (const match of text.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)/g)) {
      const name = match[1];
      if (!declaredVars.has(name) && !RUNTIME_VARS.has(name)) {
        errors.push(
          `${cssPath}:${lineNo}: undefined CSS custom property ${name}`,
        );
      }
    }

    if (!themeLines.has(lineNo)) {
      for (const match of text.matchAll(/#([0-9a-fA-F]{3,8})\b/g)) {
        const hex = `#${match[1]}`;
        const lower = hex.toLowerCase();
        if (lower === "#fff" || lower === "#ffffff") {
          errors.push(
            `${cssPath}:${lineNo}: hardcoded ${hex} outside theme definitions (use var(--on-accent) or var(--favicon-surface))`,
          );
        } else {
          errors.push(
            `${cssPath}:${lineNo}: hardcoded hex color ${hex} outside theme definitions`,
          );
        }
      }
    }
  });

  // 3. Check src/**/*.{ts,tsx} for undefined var(--*) and disallowed hex literals
  for (const { rel, content } of files) {
    const clean = stripTsComments(content);
    const lines = clean.split("\n");

    lines.forEach((text, index) => {
      const lineNo = index + 1;
      for (const match of text.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)/g)) {
        const name = match[1];
        if (!declaredVars.has(name) && !RUNTIME_VARS.has(name)) {
          errors.push(
            `${rel}:${lineNo}: undefined CSS custom property ${name}`,
          );
        }
      }

      for (const match of text.matchAll(/#([0-9a-fA-F]{3,8})\b/g)) {
        const hex = `#${match[1]}`;
        const lower = hex.toLowerCase();
        const isWhite = lower === "#fff" || lower === "#ffffff";

        if (isWhite) {
          if (!WHITE_HEX_ALLOWLIST.has(rel)) {
            errors.push(
              `${rel}:${lineNo}: hardcoded ${hex} outside theme definitions (use var(--on-accent) or var(--favicon-surface))`,
            );
          }
          continue;
        }

        if (RAW_HEX_ALLOWLIST.has(rel)) continue;

        // ErrorBoundary keeps boot-safety fallbacks inside `var(--token, #...)`.
        if (
          rel === "src/components/ErrorBoundary.tsx" &&
          /var\(\s*--[a-zA-Z0-9-]+\s*,\s*#[0-9a-fA-F]{3,8}\s*\)/.test(text)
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
    });
  }

  return {
    declaredCount: declaredVars.size,
    runtimeCount: RUNTIME_VARS.size,
    errors,
  };
}

export function checkDesignTokens({
  stylesPath = STYLES_PATH,
  srcDir = SRC_DIR,
} = {}) {
  const css = fs.readFileSync(stylesPath, "utf8");
  const cssPath = path.relative(ROOT, stylesPath).split(path.sep).join("/");
  const files = walkSourceFiles(srcDir).map((filePath) => ({
    rel: path.relative(ROOT, filePath).split(path.sep).join("/"),
    content: fs.readFileSync(filePath, "utf8"),
  }));
  return analyzeDesignTokens({ css, cssPath, files });
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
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

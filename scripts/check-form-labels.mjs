#!/usr/bin/env node
/**
 * Static WCAG 1.3.1 / 4.1.2 form control accessible-name audit for desktop components.
 *
 * Recursively scans `src/components/**\/*.tsx` (excluding test files) and verifies that every:
 *   - `<input>` (except `type="hidden"` / `type="submit"` / `type="button"` / `type="reset"`)
 *   - `<select>`
 *   - `<textarea>`
 * has an accessible name via one of:
 *   1. Non-empty `aria-label` or `aria-labelledby` prop on the element itself
 *   2. Explicit `id` prop associated with a matching `<label htmlFor=...>` in the same file
 *   3. Wrapped inside an unclosed `<label>...</label>` ancestor
 *
 * Also checks standalone `<Toggle` / `<Select` usages outside `<Row>` / `<label>`
 * that omit non-empty `aria-label` / `aria-labelledby` or a matched `id`.
 *
 * Run: `pnpm check:a11y-labels`
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const componentsDir = path.join(rootDir, "src", "components");

function collectTsxFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsxFiles(full));
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".tsx") &&
      !entry.name.endsWith(".test.tsx")
    ) {
      results.push(full);
    }
  }
  return results.sort();
}

const files = collectTsxFiles(componentsDir);

/**
 * Extract the JSX opening tag starting at `startIdx` (pointing to `<`),
 * respecting quoted strings and nested `{ ... }` expressions.
 */
function readOpeningTag(source, startIdx) {
  let i = startIdx + 1;
  let braceDepth = 0;
  let quote = null;
  while (i < source.length) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\" && i + 1 < source.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      i++;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      i++;
      continue;
    }
    if (ch === ">" && braceDepth === 0) {
      const tag = source.slice(startIdx, i + 1);
      const selfClosing = /\/\s*>$/.test(tag);
      return { tag, endIdx: i + 1, selfClosing };
    }
    i++;
  }
  return null;
}

function lineNumberAt(source, idx) {
  let line = 1;
  for (let i = 0; i < idx; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Extract a JSX attribute's raw value representation from an opening tag string.
 * Returns `{ kind: "static", value }`, `{ kind: "dynamic", expr }`, or `null`.
 */
function extractAttrValue(tag, attrName) {
  const re = new RegExp(`(?:^|\\s)${escapeRegExp(attrName)}\\s*=\\s*`, "g");
  const match = re.exec(tag);
  if (!match) return null;
  const i = match.index + match[0].length;
  const ch = tag[i];
  if (ch === '"' || ch === "'") {
    const quote = ch;
    let j = i + 1;
    while (j < tag.length) {
      if (tag[j] === "\\" && j + 1 < tag.length) {
        j += 2;
        continue;
      }
      if (tag[j] === quote) {
        return { kind: "static", value: tag.slice(i + 1, j) };
      }
      j++;
    }
    return null;
  }
  if (ch === "{") {
    let depth = 0;
    let quote = null;
    for (let j = i; j < tag.length; j++) {
      const c = tag[j];
      if (quote) {
        if (c === "\\" && j + 1 < tag.length) {
          j++;
          continue;
        }
        if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") {
        quote = c;
        continue;
      }
      if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) {
          const expr = tag.slice(i + 1, j).trim();
          const strLit = expr.match(/^(['"`])([\s\S]*)\1$/);
          if (strLit) {
            return { kind: "static", value: strLit[2] };
          }
          return { kind: "dynamic", expr };
        }
      }
    }
  }
  return null;
}

function hasNonEmptyAttr(tag, attrName) {
  const val = extractAttrValue(tag, attrName);
  if (!val) return false;
  if (val.kind === "static") return val.value.trim().length > 0;
  return val.expr !== "undefined" && val.expr !== "null" && val.expr.length > 0;
}

function collectHtmlForValues(source) {
  const staticIds = new Set();
  const dynamicExprs = new Set();
  const re = /<label(?=[\s/>])/g;
  for (const match of source.matchAll(re)) {
    const parsed = readOpeningTag(source, match.index);
    if (!parsed) continue;
    const val = extractAttrValue(parsed.tag, "htmlFor");
    if (!val) continue;
    if (val.kind === "static") {
      if (val.value.trim()) staticIds.add(val.value.trim());
    } else if (val.expr) {
      dynamicExprs.add(val.expr);
    }
  }
  return { staticIds, dynamicExprs };
}

function hasAssociatedHtmlFor(tag, htmlForValues) {
  const idVal = extractAttrValue(tag, "id");
  if (!idVal) return false;
  if (idVal.kind === "static") {
    const trimmed = idVal.value.trim();
    return trimmed.length > 0 && htmlForValues.staticIds.has(trimmed);
  }
  if (!idVal.expr || idVal.expr === "undefined" || idVal.expr === "null") {
    return false;
  }
  if (htmlForValues.dynamicExprs.has(idVal.expr)) return true;
  // Also allow template/identifier pairs where both sides reference the same base id variable.
  return false;
}

/**
 * Check if `pos` is inside an unclosed `<tagName ...>...</tagName>` block.
 * Properly ignores self-closing tags (`<Row ... />`) and skips attribute strings.
 */
function isInsideTag(source, pos, tagName) {
  const openPrefix = `<${tagName}`;
  const closeRe = new RegExp(`^</${escapeRegExp(tagName)}\\s*>`);
  let depth = 0;
  let i = 0;
  while (i < pos) {
    if (source[i] !== "<") {
      i++;
      continue;
    }
    if (source.startsWith(`</${tagName}`, i)) {
      const rest = source.slice(i, pos);
      const cm = closeRe.exec(rest);
      if (cm) {
        depth = Math.max(0, depth - 1);
        i += cm[0].length;
        continue;
      }
    }
    if (source.startsWith(openPrefix, i)) {
      const next = source[i + openPrefix.length];
      const prev = i > 0 ? source[i - 1] : "";
      const validBoundary =
        (next === ">" || next === "/" || /\s/.test(next ?? "")) &&
        !/[A-Za-z0-9_.]/.test(prev);
      if (validBoundary) {
        const parsed = readOpeningTag(source, i);
        if (parsed && parsed.endIdx <= pos) {
          if (!parsed.selfClosing) depth++;
          i = parsed.endIdx;
          continue;
        }
      }
    }
    // Skip past other JSX opening tags so attributes containing tag-like strings aren't scanned.
    if (/^<[A-Za-z]/.test(source.slice(i, i + 2))) {
      const parsed = readOpeningTag(source, i);
      if (parsed && parsed.endIdx <= pos) {
        i = parsed.endIdx;
        continue;
      }
    }
    i++;
  }
  return depth > 0;
}

/** Replace JS/TS comments with spaces (preserving newlines) so tags inside comments aren't flagged. */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) =>
    m.replace(/[^\n]/g, " "),
  );
}

const violations = [];

for (const fullPath of files) {
  const file = path.basename(fullPath);
  const rawSource = fs.readFileSync(fullPath, "utf8");
  const source = stripComments(rawSource);
  const relPath = path.relative(rootDir, fullPath);
  const htmlForValues = collectHtmlForValues(source);

  // 1. Check native form controls: <input, <select, <textarea
  const nativeRe = /<(input|select|textarea)(?=[\s/>])/g;
  for (const match of source.matchAll(nativeRe)) {
    const tagName = match[1];
    const startIdx = match.index;
    const parsed = readOpeningTag(source, startIdx);
    if (!parsed) continue;
    const tag = parsed.tag;

    // Skip non-labeling input types
    if (
      tagName === "input" &&
      /\btype\s*=\s*["'](?:hidden|submit|button|reset)["']/.test(tag)
    ) {
      continue;
    }

    const hasAriaLabel =
      hasNonEmptyAttr(tag, "aria-label") ||
      hasNonEmptyAttr(tag, "aria-labelledby");
    const hasMatchedId = hasAssociatedHtmlFor(tag, htmlForValues);
    const hasLabelAncestor = isInsideTag(source, startIdx, "label");
    // SettingsControls.tsx primitives consume SettingsRowContext for label/id wiring
    const isSettingsControlPrimitive =
      file === "SettingsControls.tsx" &&
      (hasNonEmptyAttr(tag, "aria-labelledby") || hasNonEmptyAttr(tag, "id"));

    if (
      !hasAriaLabel &&
      !hasMatchedId &&
      !hasLabelAncestor &&
      !isSettingsControlPrimitive
    ) {
      violations.push({
        file: relPath,
        line: lineNumberAt(source, startIdx),
        kind: `<${tagName}>`,
        snippet: tag.replace(/\s+/g, " ").slice(0, 120),
      });
    }
  }

  // 2. Check standalone <Toggle / <Select outside <Row> / <label>
  if (file !== "SettingsControls.tsx") {
    const compRe = /<(Toggle|Select)(?=[\s/>])/g;
    for (const match of source.matchAll(compRe)) {
      const compName = match[1];
      const startIdx = match.index;
      const parsed = readOpeningTag(source, startIdx);
      if (!parsed) continue;
      const tag = parsed.tag;

      const hasExplicitLabel =
        hasNonEmptyAttr(tag, "aria-label") ||
        hasNonEmptyAttr(tag, "aria-labelledby") ||
        hasAssociatedHtmlFor(tag, htmlForValues);
      const insideRow = isInsideTag(source, startIdx, "Row");
      const insideLabel = isInsideTag(source, startIdx, "label");

      if (!hasExplicitLabel && !insideRow && !insideLabel) {
        violations.push({
          file: relPath,
          line: lineNumberAt(source, startIdx),
          kind: `<${compName}> (standalone)`,
          snippet: tag.replace(/\s+/g, " ").slice(0, 120),
        });
      }
    }
  }
}

if (violations.length > 0) {
  console.error(
    `\n✗ Found ${violations.length} form control(s) without an accessible name:\n`,
  );
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line}  ${v.kind}`);
    console.error(`    ${v.snippet}`);
  }
  console.error(
    "\nFix: add non-empty aria-label, aria-labelledby, explicit <label htmlFor={id}>, wrap in <label>, or place inside <Row>.\n",
  );
  process.exit(1);
}

console.log(
  `✓ Form label audit passed (${files.length} component files checked, 0 unlabeled controls).`,
);

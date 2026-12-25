#!/usr/bin/env node
/**
 * Static WCAG 1.3.1 / 4.1.2 form control accessible-name audit for desktop components.
 *
 * Scans `src/components/*.tsx` (excluding test files) and verifies that every:
 *   - `<input>` (except `type="hidden"` / `type="submit"` / `type="button"` / `type="reset"`)
 *   - `<select>`
 *   - `<textarea>`
 * has an accessible name via one of:
 *   1. `aria-label` or `aria-labelledby` prop on the element itself
 *   2. Explicit `id` prop (associated with `<label htmlFor=...>`)
 *   3. Wrapped inside a `<label>...</label>` ancestor
 *   4. Spread props (`{...props}` or `{...rest}`) where caller supplies label props
 *
 * Also checks standalone `<Toggle` / `<Select` usages outside `<Row>` that omit
 * `ariaLabel` / `aria-label` / `aria-labelledby` / `label`.
 *
 * Run: `pnpm check:a11y-labels`
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const componentsDir = path.join(rootDir, "src", "components");

const files = fs
  .readdirSync(componentsDir)
  .filter((f) => f.endsWith(".tsx") && !f.endsWith(".test.tsx"))
  .sort();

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
      return { tag: source.slice(startIdx, i + 1), endIdx: i + 1 };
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

/** Check if `pos` is inside an unclosed `<label ...>` or `<Row ...>` block. */
function isInsideTag(source, pos, tagName) {
  const before = source.slice(0, pos);
  const openRe = new RegExp(`<${tagName}(?:\\s|>)`, "g");
  const closeRe = new RegExp(`</${tagName}\\s*>`, "g");
  let opens = 0;
  let closes = 0;
  while (openRe.exec(before)) opens++;
  while (closeRe.exec(before)) closes++;
  return opens > closes;
}

/** Replace JS/TS comments with spaces (preserving newlines) so tags inside comments aren't flagged. */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) =>
    m.replace(/[^\n]/g, " "),
  );
}

const violations = [];

for (const file of files) {
  const fullPath = path.join(componentsDir, file);
  const rawSource = fs.readFileSync(fullPath, "utf8");
  const source = stripComments(rawSource);
  const relPath = path.relative(rootDir, fullPath);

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
      /\baria-label\s*=/.test(tag) || /\baria-labelledby\s*=/.test(tag);
    const hasId = /\bid\s*=/.test(tag);
    const hasLabelAncestor = isInsideTag(source, startIdx, "label");
    // SettingsControls.tsx primitives consume SettingsRowContext for label/id wiring
    const isSettingsControlPrimitive =
      file === "SettingsControls.tsx" &&
      (/\baria-labelledby\s*=/.test(tag) || /\bid\s*=/.test(tag));

    if (
      !hasAriaLabel &&
      !hasId &&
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

  // 2. Check standalone <Toggle / <Select outside <Row>
  if (file !== "SettingsControls.tsx") {
    const compRe = /<(Toggle|Select)(?=[\s/>])/g;
    for (const match of source.matchAll(compRe)) {
      const compName = match[1];
      const startIdx = match.index;
      const parsed = readOpeningTag(source, startIdx);
      if (!parsed) continue;
      const tag = parsed.tag;

      const hasExplicitLabel =
        /\bariaLabel\s*=/.test(tag) ||
        /\baria-label\s*=/.test(tag) ||
        /\baria-labelledby\s*=/.test(tag) ||
        /\bid\s*=/.test(tag) ||
        /\blabel\s*=/.test(tag);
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
    "\nFix: add aria-label, aria-labelledby, explicit <label htmlFor={id}>, wrap in <label>, or place inside <Row>.\n",
  );
  process.exit(1);
}

console.log(
  `✓ Form label audit passed (${files.length} component files checked, 0 unlabeled controls).`,
);

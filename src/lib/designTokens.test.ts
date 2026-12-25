import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error ESM verification script has no .d.ts declaration
import * as tokenCheck from "../../scripts/check-design-tokens.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const SRC_DIR = path.join(REPO_ROOT, "src");

function collectDiskCssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectDiskCssFiles(full));
    } else if (entry.name.endsWith(".css")) {
      out.push(path.relative(REPO_ROOT, full).split(path.sep).join("/"));
    }
  }
  return out.sort();
}

const baseCss = ":root { --ink: #1A1816; --on-accent: #FFFEFA; }";

describe("check-design-tokens", () => {
  it("passes on the repository stylesheet and source files", () => {
    const result = tokenCheck.checkDesignTokens();
    expect(result.errors).toEqual([]);
    expect(result.declaredCount).toBeGreaterThan(20);
  });

  it("covers every shipped stylesheet under src/, including briefingUi and E-Ink", () => {
    const result = tokenCheck.checkDesignTokens();
    const diskCssFiles = collectDiskCssFiles(SRC_DIR);

    expect(result.checkedStylesheets[0]).toBe("src/styles.css");
    expect(new Set(result.checkedStylesheets).size).toBe(
      result.checkedStylesheets.length,
    );
    expect([...result.checkedStylesheets].sort()).toEqual(diskCssFiles);
    expect(result.checkedStylesheets).toEqual(
      expect.arrayContaining([
        "src/styles.css",
        "src/themePresets.css",
        "src/einkMode.css",
        "src/briefingUi.css",
      ]),
    );
    expect(result.declaredCount).toBeGreaterThan(100);
  });

  it("auto-discovers new and nested CSS files under srcDir and catches violations", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "papr-design-tokens-"),
    );
    try {
      const tmpSrc = path.join(tmpDir, "src");
      const nestedDir = path.join(tmpSrc, "components", "nested");
      fs.mkdirSync(nestedDir, { recursive: true });

      const stylesPath = path.join(tmpSrc, "styles.css");
      const briefingPath = path.join(tmpSrc, "briefingUi.css");
      const nestedCssPath = path.join(nestedDir, "feature.css");

      fs.writeFileSync(stylesPath, `${baseCss}\n.ok { color: var(--ink); }\n`);
      fs.writeFileSync(
        briefingPath,
        ".briefing-card { color: var(--missing-briefing-token); background: #fff; }\n",
      );
      fs.writeFileSync(
        nestedCssPath,
        ".nested-panel { border-color: var(--missing-nested-token); color: #123456; }\n",
      );

      // Use a non-canonical stylesPath to confirm path.resolve() deduplication.
      const nonCanonicalStylesPath = path.join(
        tmpSrc,
        "components",
        "..",
        "styles.css",
      );
      const result = tokenCheck.checkDesignTokens({
        stylesPath: nonCanonicalStylesPath,
        srcDir: tmpSrc,
      });

      expect(result.checkedStylesheets).toHaveLength(3);
      expect(result.checkedStylesheets[0]).toMatch(/styles\.css$/);
      expect(result.checkedStylesheets[1]).toMatch(/briefingUi\.css$/);
      expect(result.checkedStylesheets[2]).toMatch(
        /components\/nested\/feature\.css$/,
      );

      expect(
        result.errors.some(
          (e: string) =>
            e.includes("briefingUi.css") &&
            e.includes(
              "undefined CSS custom property --missing-briefing-token",
            ),
        ),
      ).toBe(true);
      expect(
        result.errors.some(
          (e: string) =>
            e.includes("briefingUi.css") && e.includes("hardcoded #fff"),
        ),
      ).toBe(true);
      expect(
        result.errors.some(
          (e: string) =>
            e.includes("components/nested/feature.css") &&
            e.includes("undefined CSS custom property --missing-nested-token"),
        ),
      ).toBe(true);
      expect(
        result.errors.some(
          (e: string) =>
            e.includes("components/nested/feature.css") &&
            e.includes("hardcoded hex color #123456"),
        ),
      ).toBe(true);

      // Explicit extraStylesPaths: [] must preserve override semantics and not
      // fall back to auto-discovery.
      const overrideResult = tokenCheck.checkDesignTokens({
        stylesPath,
        srcDir: tmpSrc,
        extraStylesPaths: [],
      });
      expect(overrideResult.checkedStylesheets).toHaveLength(1);
      expect(overrideResult.checkedStylesheets[0]).toMatch(/styles\.css$/);
      expect(overrideResult.errors).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("validates the E-Ink overlay stylesheet rather than skipping its tokens", () => {
    const cssPath = new URL("../einkMode.css", import.meta.url).pathname;
    const result = tokenCheck.checkDesignTokens({
      extraStylesPaths: [cssPath],
    });
    const einkErrors = result.errors.filter((e: string) =>
      e.includes("einkMode.css"),
    );
    expect(einkErrors).toEqual([]);
    expect(result.declaredCount).toBeGreaterThan(60);
  });

  it("flags undefined CSS custom properties and disallowed #fff literals", () => {
    const result = tokenCheck.analyzeDesignTokens({
      css: `:root { --ink: #1A1816; --on-accent: #FFFEFA; }\n.btn { color: #fff; border-color: var(--missing-token); }\n`,
      files: [
        {
          rel: "src/components/Sample.tsx",
          content: `export const x = { color: "var(--also-missing)", background: "#ffffff" };\n`,
        },
      ],
    });
    expect(
      result.errors.some((e: string) => e.includes("--missing-token")),
    ).toBe(true);
    expect(
      result.errors.some((e: string) => e.includes("--also-missing")),
    ).toBe(true);
    expect(
      result.errors.some((e: string) => e.includes("hardcoded #fff")),
    ).toBe(true);
    expect(
      result.errors.some((e: string) => e.includes("hardcoded #ffffff")),
    ).toBe(true);
  });

  it("allows declared tokens, runtime tokens, and theme block hex definitions", () => {
    const result = tokenCheck.analyzeDesignTokens({
      css: `:root { --ink: #1A1816; --on-accent: #FFFEFA; }\n[data-mode="dark"] { --ink: #EBE7E4; }\n.btn { color: var(--on-accent); width: var(--col-sidebar); }\n`,
      files: [
        {
          rel: "src/components/Sample.tsx",
          content: `export const x = { color: "var(--ink)", borderColor: "var(--tag-c)" };\n`,
        },
      ],
    });
    expect(result.errors).toEqual([]);
  });

  it("does not treat BEM selector suffixes as custom property declarations", () => {
    const result = tokenCheck.analyzeDesignTokens({
      css: `${baseCss}\n.foo--bar:hover { color: var(--ink); }\n.baz--qux::before { content: ""; }\n`,
      files: [
        {
          rel: "src/components/Sample.tsx",
          content: `export const x = { color: "var(--bar)", borderColor: "var(--qux)" };\n`,
        },
      ],
    });
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0]).toContain("undefined CSS custom property --bar");
    expect(result.errors[1]).toContain("undefined CSS custom property --qux");
  });

  it("keeps theme detection working after top-level statements and inside at-rules", () => {
    const result = tokenCheck.analyzeDesignTokens({
      css: [
        '@import "tokens.css";',
        ":root { --ink: #1A1816; }",
        "@media (prefers-color-scheme: dark) { :root { --ink: #EBE7E4; } }",
        ".btn { color: var(--ink); }",
      ].join("\n"),
      files: [],
    });
    expect(result.errors).toEqual([]);
  });

  it("checks theme blocks by character range, not whole lines", () => {
    const result = tokenCheck.analyzeDesignTokens({
      css: `.bad { color: #fff; } ${baseCss} .also-bad { color: #ffffff; }\n`,
      files: [],
    });
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0]).toContain("hardcoded #fff");
    expect(result.errors[1]).toContain("hardcoded #ffffff");
  });

  it("handles CRLF stylesheets and reports accurate line numbers", () => {
    const result = tokenCheck.analyzeDesignTokens({
      css: `:root {\r\n  --ink: #1A1816;\r\n}\r\n.bad {\r\n  color: #fff;\r\n}\r\n`,
      files: [],
    });
    expect(result.errors).toEqual([
      "src/styles.css:5: hardcoded #fff outside theme definitions (use var(--on-accent) or var(--favicon-surface))",
    ]);
  });

  it("ignores comments in CSS and TS/TSX but still scans strings", () => {
    const result = tokenCheck.analyzeDesignTokens({
      css: `${baseCss}\n/* var(--css-comment) #fff */\n.bad { color: #123456; }\n`,
      files: [
        {
          rel: "src/components/Sample.tsx",
          content: [
            "// var(--line-comment) #fff",
            "/* var(--block-comment) #ffffff */",
            'const re = /"/;',
            "const s = `var(--template-missing)`;",
            "const x = { color: var(--ts-var) };",
            "export const X = () => <p>Don't panic</p>;",
          ].join("\n"),
        },
      ],
    });
    expect(result.errors).toEqual([
      "src/styles.css:3: hardcoded hex color #123456 outside theme definitions",
      "src/components/Sample.tsx:4: undefined CSS custom property --template-missing",
      "src/components/Sample.tsx:5: undefined CSS custom property --ts-var",
    ]);
    expect(result.errors.some((e: string) => e.includes("comment"))).toBe(
      false,
    );
  });

  it("only allows hex values inside ErrorBoundary var() fallbacks", () => {
    const result = tokenCheck.analyzeDesignTokens({
      css: baseCss,
      files: [
        {
          rel: "src/components/ErrorBoundary.tsx",
          content: [
            'const ok = { color: "var(--ink, #1A1816)" };',
            'const mixed = { color: "var(--ink, #1A1816)", background: "#222222" };',
            'const white = { color: "var(--ink, #fff)" };',
          ].join("\n"),
        },
      ],
    });
    expect(result.errors).toEqual([
      "src/components/ErrorBoundary.tsx:2: hardcoded hex color #222222 outside theme definitions",
      "src/components/ErrorBoundary.tsx:3: hardcoded #fff outside theme definitions (use var(--on-accent) or var(--favicon-surface))",
    ]);
  });

  it("only flags valid CSS hex color lengths", () => {
    const result = tokenCheck.analyzeDesignTokens({
      css: baseCss,
      files: [
        {
          rel: "src/lib/sample.ts",
          content: [
            'const issue = "#12345";',
            'const issue7 = "#1234567";',
            'const color = "#abc";',
            'const rgba = "#abcd";',
            'const rrggbb = "#abcdef";',
            'const rrggbbaa = "#abcdef01";',
          ].join("\n"),
        },
      ],
    });
    expect(result.errors.map((e: string) => e.split("hardcoded ")[1])).toEqual([
      "hex color #abc outside theme definitions",
      "hex color #abcd outside theme definitions",
      "hex color #abcdef outside theme definitions",
      "hex color #abcdef01 outside theme definitions",
    ]);
  });
});

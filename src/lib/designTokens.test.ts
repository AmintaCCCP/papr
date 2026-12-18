import { describe, expect, it } from "vitest";
// @ts-expect-error ESM verification script has no .d.ts declaration
import * as tokenCheck from "../../scripts/check-design-tokens.mjs";

describe("check-design-tokens", () => {
  it("passes on the repository stylesheet and source files", () => {
    const result = tokenCheck.checkDesignTokens();
    expect(result.errors).toEqual([]);
    expect(result.declaredCount).toBeGreaterThan(20);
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
});

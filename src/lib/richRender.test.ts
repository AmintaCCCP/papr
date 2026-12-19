// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import {
  enhanceArticleHtml,
  hasCodeBlocks,
  hasMathDelimiters,
  splitMathSegments,
} from "./richRender";

describe("richRender", () => {
  it("returns plain prose unchanged without triggering code or math pipelines", async () => {
    const html = "<p>A quiet essay about print typography and margins.</p>";
    expect(hasCodeBlocks(html)).toBe(false);
    expect(hasMathDelimiters(html)).toBe(false);
    const out = await enhanceArticleHtml(html);
    expect(out).toBe(html);
  });

  it("highlights fenced code blocks with language classes", async () => {
    const html =
      '<pre><code class="language-rust">fn main() { println!("hi"); }</code></pre>';
    const out = await enhanceArticleHtml(html);
    expect(out).toContain("hljs");
    expect(out).toContain("hljs-keyword");
    expect(out).toContain("fn");
  });

  it("renders display math ($$...$$ and \\[...\\]) and inline math (\\(...\\) and $...$)", async () => {
    const html =
      "<p>Inline $E = mc^2$ and \\(a^2 + b^2 = c^2\\).</p><p>$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$</p><p>\\[\\sum_{i=1}^n i\\]</p>";
    const out = await enhanceArticleHtml(html);
    expect(out).toContain("katex");
    expect(out).toContain("katex-display");
    // output: "html" mode must not emit MathML that confuses plain-text HighlightLayer offsets
    expect(out).not.toContain("<math");
  });

  it("skips math inside code, pre, a, kbd, samp, and var elements", async () => {
    const html = [
      "<pre><code>const cost = $x + $y;</code></pre>",
      "<p><code>$a + b$</code></p>",
      '<p><a href="https://example.com">$a + b$</a></p>',
      "<p><kbd>$x$</kbd> <samp>$y$</samp> <var>$z$</var></p>",
    ].join("");
    const out = await enhanceArticleHtml(html);
    expect(out).not.toContain("katex");
  });

  it("does not treat currency amounts or escaped dollar signs as math", async () => {
    const cases = [
      "<p>Coffee costs $5 today.</p>",
      "<p>Tickets are $10 to $20 each.</p>",
      "<p>Range is $5-$10 or between $5.00 and $12.50.</p>",
      "<p>Escaped \\$x\\$ stays literal.</p>",
    ];
    for (const html of cases) {
      const out = await enhanceArticleHtml(html);
      expect(out).not.toContain("katex");
    }
    expect(splitMathSegments("Tickets are $10 to $20 each.")).toBeNull();
    expect(splitMathSegments("Price is $5-$10.")).toBeNull();
    expect(splitMathSegments("Escaped \\$x\\$ here.")).toBeNull();
  });
});

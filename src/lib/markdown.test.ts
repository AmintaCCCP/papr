// @vitest-environment jsdom
import { marked } from "marked";
import { describe, expect, it } from "vitest";
import { renderMarkdown, renderRsshubMarkdown } from "./markdown";

describe("renderMarkdown", () => {
  it("renders GFM tables with safe alignment attributes", () => {
    const md = [
      "| Category | Code | Count |",
      "| :--- | :---: | ---: |",
      "| News | `news` | 10 |",
    ].join("\n");

    const doc = new DOMParser().parseFromString(
      renderMarkdown(md),
      "text/html",
    );
    const table = doc.querySelector("table");
    expect(table).toBeTruthy();

    const headers = Array.from(doc.querySelectorAll("thead th"));
    expect(headers.map((th) => th.textContent)).toEqual([
      "Category",
      "Code",
      "Count",
    ]);
    expect(headers.map((th) => th.getAttribute("align"))).toEqual([
      "left",
      "center",
      "right",
    ]);
    expect(doc.querySelector("tbody td code")?.textContent).toBe("news");
  });

  it("renders headings, lists, blockquotes, links, and fenced code blocks", () => {
    const md = [
      "### Usage",
      "",
      "- First **item**",
      "- Second `item`",
      "",
      "> Quoted note",
      "",
      "[Docs](https://docs.rsshub.app/routes)",
      "",
      "```sh",
      "echo hello",
      "```",
    ].join("\n");

    const doc = new DOMParser().parseFromString(
      renderMarkdown(md),
      "text/html",
    );
    expect(doc.querySelector("h3")?.textContent).toBe("Usage");
    expect(doc.querySelectorAll("ul li").length).toBe(2);
    expect(doc.querySelector("strong")?.textContent).toBe("item");
    expect(doc.querySelector("blockquote p")?.textContent).toBe("Quoted note");
    const link = doc.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://docs.rsshub.app/routes");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(doc.querySelector("pre code")?.textContent).toContain("echo hello");
  });

  it("strips XSS vectors including scripts, event handlers, iframes, and javascript: links", () => {
    const md = [
      "<script>window.__pwned = 1;</script>",
      '<img src="x" onerror="alert(1)" />',
      '<iframe src="https://evil.example"></iframe>',
      '<a href="javascript:alert(1)" onclick="alert(2)">Bad</a>',
      "",
      "[JS Link](javascript:alert(3))",
      "",
      '<table><tbody><tr><td align="expression(alert(1))">cell</td></tr></tbody></table>',
    ].join("\n");

    const html = renderMarkdown(md);
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector("script")).toBeNull();
    expect(doc.querySelector("iframe")).toBeNull();
    expect(doc.querySelector("img")).toBeNull();
    expect(html.toLowerCase()).not.toContain("onerror");
    expect(html.toLowerCase()).not.toContain("onclick");
    expect(html.toLowerCase()).not.toContain("javascript:");
    const links = Array.from(doc.querySelectorAll("a"));
    expect(links.length).toBe(2);
    for (const a of links) {
      expect(a.getAttribute("href")).toBeNull();
    }
    expect(doc.querySelector("td")?.getAttribute("align")).toBeNull();
  });

  it("enables line breaks without mutating global marked defaults", () => {
    expect(marked.defaults.breaks).toBe(false);
    const html = renderMarkdown("line one\nline two");
    expect(html).toContain("<br>");
    expect(marked.defaults.breaks).toBe(false);
  });

  it("folds paired <think> blocks into collapsed details cards when foldThink is enabled", () => {
    const md = "<think>\nFirst step\n- Bullet\n</think>\n\nFinal **answer**.";
    const html = renderMarkdown(md, {
      foldThink: true,
      thinkLabel: "思考过程",
      thinkingLabel: "正在思考…",
    });
    const doc = new DOMParser().parseFromString(html, "text/html");
    const details = doc.querySelector("details.ai-think-card");
    expect(details).toBeTruthy();
    expect(details?.hasAttribute("open")).toBe(false);
    expect(details?.querySelector("summary")?.textContent).toBe("思考过程");
    expect(details?.querySelector(".ai-think-body")?.textContent).toContain(
      "First step",
    );
    expect(doc.querySelector("strong")?.textContent).toBe("answer");
  });

  it("renders unclosed streaming <think> blocks as open thinking cards", () => {
    const md = "<think>\nAnalyzing trade-offs...";
    const html = renderMarkdown(md, {
      foldThink: true,
      thinkLabel: "Thinking process",
      thinkingLabel: "Thinking…",
    });
    const doc = new DOMParser().parseFromString(html, "text/html");
    const details = doc.querySelector("details.ai-think-card");
    expect(details).toBeTruthy();
    expect(details?.hasAttribute("open")).toBe(true);
    expect(details?.querySelector("summary")?.textContent).toBe("Thinking…");
    expect(details?.querySelector(".ai-think-body")?.textContent).toContain(
      "Analyzing trade-offs...",
    );
  });

  it("does not fold <think> literals inside fenced code blocks and still strips XSS inside <think>", () => {
    const md = [
      "<think>",
      "<script>alert(1)</script>",
      '<a href="javascript:alert(2)" onclick="alert(3)">evil</a>',
      '<div class="evil-class">safe text</div>',
      "</think>",
      "",
      "```xml",
      "<think>literal code</think>",
      "```",
    ].join("\n");
    const html = renderMarkdown(md, { foldThink: true });
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector("script")).toBeNull();
    expect(html.toLowerCase()).not.toContain("javascript:");
    expect(html.toLowerCase()).not.toContain("onclick");
    expect(html).not.toContain("evil-class");
    expect(doc.querySelector("details.ai-think-card")?.textContent).toContain(
      "safe text",
    );
    expect(doc.querySelector("pre code")?.textContent).toContain(
      "<think>literal code</think>",
    );
  });
});

describe("renderRsshubMarkdown", () => {
  it("wraps GFM tables in .rsshub-md-table-wrap for horizontal overflow", () => {
    const md = "| Key | Value |\n| --- | --- |\n| `a` | 1 |";
    const doc = new DOMParser().parseFromString(
      renderRsshubMarkdown(md),
      "text/html",
    );
    const wrap = doc.querySelector(".rsshub-md-table-wrap");
    expect(wrap).toBeTruthy();
    expect(wrap?.querySelector("table")).toBeTruthy();
  });

  it("converts VitePress ::: tip admonitions into blockquotes without touching fenced code", () => {
    const md = [
      "::: tip",
      "Use `day` or `week` for **time**.",
      ":::",
      "",
      "```md",
      "::: tip",
      "literal inside fence",
      ":::",
      "```",
    ].join("\n");

    const doc = new DOMParser().parseFromString(
      renderRsshubMarkdown(md),
      "text/html",
    );
    const quote = doc.querySelector("blockquote");
    expect(quote).toBeTruthy();
    expect(quote?.textContent).toContain("Use day or week for time.");
    expect(quote?.textContent).not.toContain(":::");
    expect(doc.querySelector("pre code")?.textContent).toContain("::: tip");
  });

  it("keeps GFM task list checkboxes in an inert disabled form", () => {
    const doc = new DOMParser().parseFromString(
      renderRsshubMarkdown("- [x] done\n- [ ] todo"),
      "text/html",
    );
    const boxes = doc.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"][disabled]',
    );
    expect(boxes.length).toBe(2);
    expect(boxes[0].hasAttribute("checked")).toBe(true);
    expect(boxes[1].hasAttribute("checked")).toBe(false);
    expect(boxes[0].getAttribute("name")).toBeNull();
  });
});

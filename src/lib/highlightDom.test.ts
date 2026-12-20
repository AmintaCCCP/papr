// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { Highlight } from "../types";
import { applyHighlights } from "./highlightDom";

function makeHl(
  overrides: Partial<Highlight> & { id: number; quote: string },
): Highlight {
  return {
    articleId: 1,
    prefix: "",
    suffix: "",
    textOffset: 0,
    color: "yellow",
    note: "",
    createdAt: "2026-12-11T00:00:00Z",
    ...overrides,
  };
}

describe("applyHighlights", () => {
  it("merges same-range legacy and expanded-link highlights into one mark with data-hl-ids and note badge", () => {
    const root = document.createElement("div");
    root.innerHTML =
      '<p>See <a href="https://example.com/long" data-orig-text="https://t.co/abc">https://example.com/long</a> today.</p>';

    const expanded = makeHl({
      id: 2,
      quote: "https://example.com/long",
      prefix: "See ",
      suffix: " today.",
      textOffset: 4,
      note: "",
    });
    const legacy = makeHl({
      id: 1,
      quote: "abc",
      prefix: "See https://t.co/",
      suffix: " today.",
      textOffset: 17,
      note: "Legacy note",
    });

    const orphaned = applyHighlights(root, [expanded, legacy]);
    expect(orphaned).toEqual([]);

    const marks = root.querySelectorAll<HTMLElement>("mark[data-hl]");
    expect(marks).toHaveLength(1);
    expect(marks[0].dataset.hl).toBe("2");
    expect(marks[0].dataset.hlIds).toBe("2,1");
    expect(marks[0].dataset.note).toBe("1");
    expect(marks[0].textContent).toBe("https://example.com/long");
  });

  it("keeps re-anchoring group fallback members when group[0] fails after a narrower mark wraps", () => {
    const root = document.createElement("div");
    root.innerHTML =
      '<p>See <a href="https://example.com/long" data-orig-text="https://t.co/abc">https://example.com/long</a> today.</p>';

    const inner = makeHl({
      id: 3,
      quote: "example",
      prefix: "See https://",
      suffix: ".com/long today.",
      textOffset: 12,
    });
    const expanded = makeHl({
      id: 2,
      quote: "https://example.com/long",
      prefix: "See ",
      suffix: " today.",
      textOffset: 4,
    });
    const legacy = makeHl({
      id: 1,
      quote: "abc",
      prefix: "See https://t.co/",
      suffix: " today.",
      textOffset: 17,
      note: "Preserved note",
    });

    const orphaned = applyHighlights(root, [expanded, legacy, inner]);
    expect(orphaned).toContain(2);
    expect(orphaned).not.toContain(1);
    expect(orphaned).not.toContain(3);

    const markIds = [
      ...root.querySelectorAll<HTMLElement>("mark[data-hl]"),
    ].map((m) => Number(m.dataset.hl));
    expect(markIds).toContain(3);
    expect(markIds).toContain(1);
  });

  it("orphans every member of a group when no member can re-anchor", () => {
    const root = document.createElement("div");
    root.innerHTML = "<p>Unrelated paragraph.</p>";

    const h1 = makeHl({ id: 10, quote: "missing quote one", textOffset: 0 });
    const h2 = makeHl({ id: 11, quote: "missing quote two", textOffset: 5 });

    const orphaned = applyHighlights(root, [h1, h2]);
    expect(orphaned).toEqual([10, 11]);
    expect(root.querySelectorAll("mark[data-hl]")).toHaveLength(0);
  });

  it("sets normalized data-hl-color without inline backgroundColor, borderRadius, or cursor styles", () => {
    const root = document.createElement("div");
    root.innerHTML = "<p>Alpha beta gamma.</p>";

    const known = makeHl({
      id: 20,
      quote: "Alpha",
      textOffset: 0,
      color: "purple",
    });
    const unknown = makeHl({
      id: 21,
      quote: "gamma",
      textOffset: 11,
      color: "legacy-orange",
    });

    const orphaned = applyHighlights(root, [known, unknown]);
    expect(orphaned).toEqual([]);

    const knownMark = root.querySelector<HTMLElement>('mark[data-hl="20"]');
    const unknownMark = root.querySelector<HTMLElement>('mark[data-hl="21"]');
    expect(knownMark).not.toBeNull();
    expect(unknownMark).not.toBeNull();

    expect(knownMark?.dataset.hlColor).toBe("purple");
    expect(knownMark?.style.backgroundColor).toBe("");
    expect(knownMark?.style.borderRadius).toBe("");
    expect(knownMark?.style.cursor).toBe("");

    expect(unknownMark?.dataset.hlColor).toBe("yellow");
    expect(unknownMark?.style.backgroundColor).toBe("");
  });
});

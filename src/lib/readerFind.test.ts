// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  applyReaderFindHighlights,
  clearReaderFindHighlights,
  FIND_HIGHLIGHT_ALL,
  FIND_HIGHLIGHT_CURRENT,
  findTextMatchesInContainer,
} from "./readerFind";
import { getReaderFindCopy } from "./readerFindI18n";
import { getEffectiveShortcutKeys, matchesShortcut } from "./shortcuts";

describe("readerFind", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    delete (globalThis as { Highlight?: unknown }).Highlight;
    delete (globalThis as { CSS?: unknown }).CSS;
  });

  it("matches English and CJK text including bilingual .papr-bilingual-tr blocks and case toggling", () => {
    const root = document.createElement("div");
    root.innerHTML = `
      <p>Local-First API design and api ergonomics.</p>
      <p class="papr-bilingual-tr">本地优先 API 设计与中文术语检索。</p>
      <script>const api = "ignored";</script>
    `;
    document.body.appendChild(root);

    const insensitive = findTextMatchesInContainer(root, "api", false);
    expect(insensitive).toHaveLength(3);

    const sensitive = findTextMatchesInContainer(root, "API", true);
    expect(sensitive).toHaveLength(2);

    const cjk = findTextMatchesInContainer(root, "本地优先", false);
    expect(cjk).toHaveLength(1);
    expect(cjk[0].toString()).toBe("本地优先");
  });

  it("uses CSS.highlights when available without mutating article DOM or mark[data-hl]", () => {
    const store = new Map<string, unknown>();
    (globalThis as unknown as { CSS: unknown }).CSS = {
      highlights: {
        set: (name: string, val: unknown) => store.set(name, val),
        delete: (name: string) => store.delete(name),
      },
    };
    (globalThis as unknown as { Highlight: unknown }).Highlight = class {
      ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    };

    const root = document.createElement("div");
    root.innerHTML = `<p>Alpha <mark data-hl="42">Alpha highlight</mark> and Alpha.</p>`;
    document.body.appendChild(root);
    const originalHtml = root.innerHTML;

    const matches = findTextMatchesInContainer(root, "Alpha", false);
    expect(matches).toHaveLength(3);

    const applied = applyReaderFindHighlights(root, matches, 1);
    expect(applied.mode).toBe("css-highlight");
    expect(store.has(FIND_HIGHLIGHT_ALL)).toBe(true);
    expect(store.has(FIND_HIGHLIGHT_CURRENT)).toBe(true);
    expect(root.innerHTML).toBe(originalHtml);
    expect(root.querySelector('mark[data-hl="42"]')).toBeTruthy();

    clearReaderFindHighlights(root);
    expect(store.size).toBe(0);
  });

  it("falls back to reversible <mark data-reader-find='1'> and preserves mark[data-hl] on clear", () => {
    const root = document.createElement("div");
    root.innerHTML = `<p>Papr <mark data-hl="7">Papr note</mark> Papr.</p>`;
    document.body.appendChild(root);

    const matches = findTextMatchesInContainer(root, "Papr", false);
    expect(matches).toHaveLength(3);

    const applied = applyReaderFindHighlights(root, matches, 0);
    expect(applied.mode).toBe("dom-mark");
    expect(root.querySelectorAll('mark[data-reader-find="1"]')).toHaveLength(3);
    expect(
      root.querySelectorAll('mark[data-reader-find-current="1"]'),
    ).toHaveLength(1);
    expect(root.querySelector('mark[data-hl="7"]')).toBeTruthy();

    clearReaderFindHighlights(root);
    expect(root.querySelectorAll('mark[data-reader-find="1"]')).toHaveLength(0);
    const userHl = root.querySelector('mark[data-hl="7"]');
    expect(userHl?.textContent).toBe("Papr note");
    expect(root.textContent).toBe("Papr Papr note Papr.");
  });

  it("registers find-in-article as Mod+F unaffected by single-character shortcut mode", () => {
    expect(
      getEffectiveShortcutKeys("find-in-article", {
        characterShortcutsMode: "off",
      }),
    ).toEqual(["Mod", "F"]);
    const evt = {
      key: "f",
      code: "KeyF",
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      keyCode: 0,
      defaultPrevented: false,
    } as unknown as KeyboardEvent;
    expect(
      matchesShortcut(evt, "find-in-article", {
        characterShortcutsMode: "off",
      }),
    ).toBe(true);
  });

  it("provides localized copy across zh, en, and ja", () => {
    expect(getReaderFindCopy("zh-CN").toolbarButton).toBe("在文中查找");
    expect(getReaderFindCopy("en-US").toolbarButton).toBe("Find in article");
    expect(getReaderFindCopy("ja-JP").toolbarButton).toBe("記事内を検索");
  });
});

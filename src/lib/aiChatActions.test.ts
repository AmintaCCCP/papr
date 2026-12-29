import { describe, expect, it } from "vitest";
import {
  formatMergedQaNote,
  formatObsidianQaMarkdown,
  formatQaForHighlight,
  pickLocaleCopy,
  resolveTargetArticleId,
  stripThinkBlocks,
} from "./aiChatActions";

describe("aiChatActions", () => {
  it("picks localized copy for zh, ja, and en", () => {
    const zh = pickLocaleCopy("zh-CN");
    const ja = pickLocaleCopy("ja");
    const en = pickLocaleCopy("en-US");

    expect(zh.saveNote).toBe("存笔记");
    expect(zh.selectedCount(2)).toBe("已选 2 条");
    expect(zh.selectMessageToggle).toBe("选择此消息");
    expect(zh.deselectMessageToggle).toBe("取消选择此消息");
    expect(zh.noteSavedToArticleToast("文章 A")).toContain("文章 A");
    expect(zh.mergedNoteSavedToArticleToast("文章 A")).toContain("文章 A");
    expect(zh.notesSavedToMultipleArticlesToast(2, 2)).toContain("2");

    expect(ja.saveNote).toBe("ノート保存");
    expect(ja.selectMessageToggle).toBe("このメッセージを選択");
    expect(ja.deselectMessageToggle).toBe("このメッセージの選択を解除");
    expect(ja.noteSavedToArticleToast("記事A")).toContain("記事A");

    expect(en.saveNote).toBe("Save note");
    expect(en.selectMessageToggle).toBe("Select message");
    expect(en.deselectMessageToggle).toBe("Deselect message");
    expect(en.noteSavedToArticleToast("Article A")).toContain("Article A");
    expect(pickLocaleCopy(undefined).exportObsidian).toBe("Export to Obsidian");
  });

  it("resolves target article ID from contexts first, then falls back to selectedArticleId", () => {
    expect(
      resolveTargetArticleId(42, [
        { kind: "article", articleId: 9, title: "Old" },
      ]),
    ).toBe(9);
    expect(
      resolveTargetArticleId(42, [{ kind: "feed", feedId: 1, title: "Feed" }]),
    ).toBe(42);
    expect(
      resolveTargetArticleId(null, [
        { kind: "feed", feedId: 1, title: "Feed" },
        { kind: "article", articleId: 9, title: "Attached" },
      ]),
    ).toBe(9);
    expect(
      resolveTargetArticleId(null, [
        { kind: "feed", feedId: 1, title: "Feed" },
      ]),
    ).toBeNull();
  });

  it("strips paired and unclosed <think> blocks while keeping fenced code literals", () => {
    const md = [
      "<think>",
      "step 1",
      "step 2",
      "</think>",
      "Final conclusion.",
      "",
      "```html",
      "<think>literal</think>",
      "```",
    ].join("\n");

    const cleaned = stripThinkBlocks(md);
    expect(cleaned).not.toContain("step 1");
    expect(cleaned).toContain("Final conclusion.");
    expect(cleaned).toContain("<think>literal</think>");

    const streaming = "Intro\n<think>still thinking without close";
    expect(stripThinkBlocks(streaming)).toBe("Intro");
  });

  it("formats single and merged Q&A highlight notes without <think> text", () => {
    const single = formatQaForHighlight(
      "What is CRDT?",
      "<think>internal reasoning</think>CRDT converges without a central server.",
    );
    expect(single.quote).toBe("What is CRDT?");
    expect(single.note).toContain("CRDT converges without a central server.");
    expect(single.note).not.toContain("internal reasoning");

    const merged = formatMergedQaNote(
      [
        {
          question: "Q1",
          answer: "<think>r1</think>A1",
        },
        {
          question: "Q2",
          answer: "A2",
        },
      ],
      "Local-First Sync",
    );
    expect(merged.quote).toBe("Local-First Sync");
    expect(merged.note).toContain("### 1. Q1");
    expect(merged.note).toContain("A1");
    expect(merged.note).toContain("### 2. Q2");
    expect(merged.note).toContain("A2");
    expect(merged.note).not.toContain("r1");
  });

  it("formats Obsidian markdown with frontmatter, source url, and stripped answers", () => {
    const md = formatObsidianQaMarkdown(
      [
        {
          question: "Why SQLite?",
          answer: "<think>hmm</think>Local durability.",
        },
      ],
      "Local-First Notes",
      "https://example.com/local-first",
    );
    expect(md).toContain('title: "Local-First Notes"');
    expect(md).toContain('source: "https://example.com/local-first"');
    expect(md).toContain("## 1. Why SQLite?");
    expect(md).toContain("Local durability.");
    expect(md).not.toContain("hmm");
  });
});

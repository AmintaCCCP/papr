// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildAiChatPrintDocument,
  buildArticlePrintDocument,
  buildStudyPrintDocument,
  buildTranscriptPrintDocument,
  exportDocumentAsPdf,
  formatAiChatMarkdown,
  formatTranscriptMarkdown,
  renderPrintDocumentHtml,
} from "./exportDocument";
import * as save from "./save";

afterEach(() => {
  vi.restoreAllMocks();
  document.getElementById("papr-print-root")?.remove();
  document.documentElement.classList.remove("papr-printing");
});

describe("exportDocument", () => {
  it("builds print documents for articles, Episode Guide, Deep Read, transcripts, and AI chat", () => {
    const articleDoc = buildArticlePrintDocument(
      {
        title: "Quiet Readers",
        feedTitle: "Design Journal",
        author: "Ada",
        publishedAt: "2026-12-20T00:00:00Z",
        url: "https://example.com/quiet",
      },
      "<p>Hello</p><pre><code>const x = 1;</code></pre>",
    );
    const articleHtml = renderPrintDocumentHtml(articleDoc);
    expect(articleHtml).toContain("Quiet Readers");
    expect(articleHtml).toContain("Design Journal");
    expect(articleHtml).toContain("<code>const x = 1;</code>");
    expect(articleDoc.defaultFilename).toBe("Quiet Readers.pdf");

    const guideDoc = buildStudyPrintDocument(
      "guide",
      {
        title: "Ep 12",
        feedTitle: "Systems Pod",
        publishedAt: "2026-12-19",
        url: null,
      },
      "## Summary\n\nGreat episode [01:20].",
      "Episode Guide",
    );
    expect(guideDoc.kind).toBe("guide");
    expect(guideDoc.defaultFilename).toBe("Ep 12-guide.pdf");
    expect(guideDoc.bodyHtml).toContain("Summary");

    const deepDoc = buildStudyPrintDocument(
      "deepread",
      {
        title: "Ep 12",
        feedTitle: "Systems Pod",
        publishedAt: "2026-12-19",
        url: null,
      },
      "## Deep Dive\n\nDetailed notes.",
      "Deep Read",
    );
    expect(deepDoc.kind).toBe("deepread");
    expect(deepDoc.defaultFilename).toBe("Ep 12-deep-read.pdf");

    const cues = [
      { startSec: 0, endSec: 10, speaker: "Host", text: "Welcome back." },
      { startSec: 65, endSec: 80, speaker: "Guest", text: "Thanks!" },
    ];
    const trDoc = buildTranscriptPrintDocument(
      "Ep 12",
      cues,
      ["欢迎回来。", "谢谢！"],
      "bilingual",
    );
    expect(trDoc.bodyHtml).toContain("Host");
    expect(trDoc.bodyHtml).toContain("Welcome back.");
    expect(trDoc.bodyHtml).toContain("欢迎回来。");

    const trMd = formatTranscriptMarkdown(
      "Ep 12",
      cues,
      ["欢迎回来。", "谢谢！"],
      "bilingual",
    );
    expect(trMd).toContain("- [0:00] **Host**: Welcome back.");
    expect(trMd).toContain("  > 欢迎回来。");

    const chatMessages = [
      { role: "user" as const, content: "Summarize this" },
      { role: "assistant" as const, content: "Here is **the summary**." },
    ];
    const chatDoc = buildAiChatPrintDocument("Session 1", chatMessages);
    expect(chatDoc.bodyHtml).toContain("Summarize this");
    expect(chatDoc.bodyHtml).toContain("<strong>the summary</strong>");

    const chatMd = formatAiChatMarkdown("Session 1", chatMessages);
    expect(chatMd).toContain("## You");
    expect(chatMd).toContain("## AI Assistant");
  });

  it("mounts #papr-print-root, invokes export_a4_pdf, and falls back to window.print with numbered title", async () => {
    document.title = "Papr";
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {
      // While printing, #papr-print-root must be mounted and title set.
      expect(document.getElementById("papr-print-root")?.textContent).toContain(
        "My Article",
      );
      expect(document.title).toBe("My Article (2)");
    });
    vi.spyOn(save, "exportA4Pdf").mockResolvedValue({
      status: "print",
      suggestedTitle: "My Article (2)",
    });

    const doc = buildArticlePrintDocument(
      {
        title: "My Article",
        feedTitle: "Feed",
        author: null,
        publishedAt: null,
        url: null,
      },
      "<p>Body</p>",
    );
    const status = await exportDocumentAsPdf(doc);
    expect(status).toBe("print");
    expect(printSpy).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event("afterprint"));
    expect(document.title).toBe("Papr");
    expect(document.getElementById("papr-print-root")).toBeNull();
  });

  it("cleans up #papr-print-root immediately when native macOS PDF export saves", async () => {
    vi.spyOn(save, "exportA4Pdf").mockResolvedValue({
      status: "saved",
      suggestedTitle: "SavedDoc",
    });
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});

    const doc = buildArticlePrintDocument(
      {
        title: "SavedDoc",
        feedTitle: "Feed",
        author: null,
        publishedAt: null,
        url: null,
      },
      "<p>Body</p>",
    );
    const status = await exportDocumentAsPdf(doc);
    expect(status).toBe("saved");
    expect(printSpy).not.toHaveBeenCalled();
    expect(document.getElementById("papr-print-root")).toBeNull();
  });
});

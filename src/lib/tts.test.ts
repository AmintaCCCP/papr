// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  extractSentencesFromElement,
  extractSentencesFromHtml,
  findSentenceAtPoint,
  hasReadableTextInElement,
  hasReadableTextInHtml,
  resolveVoice,
} from "./tts";

describe("tts sentence extraction", () => {
  it("splits paragraphs and headings into ordered sentences and skips non-spoken markup", () => {
    const html = `
      <article>
        <h2>Morning Dispatch</h2>
        <p>First sentence here. Second sentence follows!</p>
        <script>console.log("do not speak");</script>
        <style>.hidden { display: none; }</style>
        <img src="photo.jpg" alt="Ignored image" />
        <svg><text>SVG label</text></svg>
        <span aria-hidden="true">Decorative badge</span>
        <p style="display: none">Hidden paragraph.</p>
        <p>Final thought?</p>
      </article>
    `;
    const sentences = extractSentencesFromHtml(html, "en");
    expect(sentences).toEqual([
      "Morning Dispatch",
      "First sentence here.",
      "Second sentence follows!",
      "Final thought?",
    ]);
  });

  it("reads text inside user highlight marks without mutating or nesting them", () => {
    const root = document.createElement("div");
    root.innerHTML = `<p>Alpha <mark data-hl="42">highlighted beta</mark> gamma. Second sentence.</p>`;
    document.body.appendChild(root);
    try {
      const beforeHtml = root.innerHTML;
      const sentences = extractSentencesFromElement(root, "en");
      expect(sentences.map((s) => s.text)).toEqual([
        "Alpha highlighted beta gamma.",
        "Second sentence.",
      ]);
      // DOM must remain completely untouched.
      expect(root.innerHTML).toBe(beforeHtml);
      expect(root.querySelectorAll("mark[data-hl]").length).toBe(1);

      const range = sentences[0].toRange();
      expect(range.toString()).toBe("Alpha highlighted beta gamma.");
    } finally {
      root.remove();
    }
  });

  it("segments CJK sentences cleanly", () => {
    const html = `<p>第一句话。第二句话！第三句？</p>`;
    expect(extractSentencesFromHtml(html, "zh")).toEqual([
      "第一句话。",
      "第二句话！",
      "第三句？",
    ]);
  });

  it("locates a clicked sentence using fallback target node", () => {
    const root = document.createElement("div");
    root.innerHTML = `<p id="p1">First paragraph sentence.</p><p id="p2">Second paragraph sentence.</p>`;
    document.body.appendChild(root);
    try {
      const sentences = extractSentencesFromElement(root, "en");
      const p2 = root.querySelector("#p2");
      const hit = findSentenceAtPoint(sentences, 0, 0, p2);
      expect(hit?.index).toBe(1);
      expect(hit?.text).toBe("Second paragraph sentence.");
    } finally {
      root.remove();
    }
  });

  it("detects readable text in DOM elements and HTML strings without false positives on non-spoken markup", () => {
    const emptyEl = document.createElement("div");
    emptyEl.innerHTML =
      '<img src="a.png" alt="photo" /><script>var x = 1;</script><span aria-hidden="true">Hidden</span><p>&nbsp;...</p>';
    expect(hasReadableTextInElement(emptyEl)).toBe(false);

    const textEl = document.createElement("div");
    textEl.innerHTML = '<figure><img src="a.png" /></figure><p>Hello world</p>';
    expect(hasReadableTextInElement(textEl)).toBe(true);

    expect(
      hasReadableTextInHtml(
        '<script>alert("hi")</script><style>body{}</style><img src="a.png" /><p>&nbsp;&mdash;</p>',
      ),
    ).toBe(false);
    expect(hasReadableTextInHtml("<p>Translated batch 1</p>")).toBe(true);
    expect(hasReadableTextInHtml("<p>第一句话。</p>")).toBe(true);
  });
});

describe("resolveVoice", () => {
  const mkVoice = (
    voiceURI: string,
    lang: string,
    isDefault = false,
  ): SpeechSynthesisVoice =>
    ({
      voiceURI,
      name: voiceURI,
      lang,
      default: isDefault,
      localService: true,
    }) as SpeechSynthesisVoice;

  const voices = [
    mkVoice("en-us-alex", "en-US", true),
    mkVoice("ja-jp-kyoko", "ja-JP"),
    mkVoice("zh-cn-tingting", "zh-CN"),
  ];

  it("prefers the explicitly persisted voiceURI", () => {
    expect(resolveVoice(voices, "ja-jp-kyoko", "en")?.voiceURI).toBe(
      "ja-jp-kyoko",
    );
  });

  it("falls back to language hint when voiceURI is empty", () => {
    expect(resolveVoice(voices, "", "zh")?.voiceURI).toBe("zh-cn-tingting");
  });

  it("falls back to system default voice when no URI or lang matches", () => {
    expect(resolveVoice(voices, "missing-uri", "fr")?.voiceURI).toBe(
      "en-us-alex",
    );
  });
});

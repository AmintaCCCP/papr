// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  extractTranslatedCueText,
  findActiveCueIndex,
  formatDurationBadge,
  formatTimestamp,
  linkifyTimestampsInHtml,
  parseChaptersFromShowNotes,
  parseTimestampSeconds,
  parseTranscriptCuesFromHtml,
  stripInlineTimestampsInHtml,
} from "./podcast";

describe("podcast utilities", () => {
  it("formats timestamps and duration badges", () => {
    expect(formatTimestamp(0)).toBe("0:00");
    expect(formatTimestamp(65)).toBe("1:05");
    expect(formatTimestamp(3661)).toBe("1:01:01");
    expect(formatTimestamp(-5)).toBe("0:00");

    expect(formatDurationBadge(null)).toBeNull();
    expect(formatDurationBadge(0)).toBeNull();
    expect(formatDurationBadge(45)).toBe("0:45");
    expect(formatDurationBadge(1800)).toBe("30m");
    expect(formatDurationBadge(4500)).toBe("1h 15m");
    expect(formatDurationBadge(3600)).toBe("1h");
  });

  it("parses valid timestamps and rejects invalid ones", () => {
    expect(parseTimestampSeconds("00:30")).toBe(30);
    expect(parseTimestampSeconds("12:34")).toBe(754);
    expect(parseTimestampSeconds("1:02:03")).toBe(3723);
    expect(parseTimestampSeconds("00:01:02.500")).toBeCloseTo(62.5);
    expect(parseTimestampSeconds("12:60")).toBeNull();
    expect(parseTimestampSeconds("not-a-time")).toBeNull();
  });

  it("extracts chapters from show notes when at least 2 timestamps exist", () => {
    const html = `
      <p>Episode topics:</p>
      <ul>
        <li>[00:00] Intro and news</li>
        <li>05:30 - Deep dive into WebVTT</li>
        <li>(1:02:15) Listener Q&amp;A</li>
      </ul>
    `;
    const chapters = parseChaptersFromShowNotes(html);
    expect(chapters).toEqual([
      { startSec: 0, title: "Intro and news" },
      { startSec: 330, title: "Deep dive into WebVTT" },
      { startSec: 3735, title: "Listener Q&A" },
    ]);

    // Only one timestamp should not trigger chapter mode.
    expect(parseChaptersFromShowNotes("<p>01:20 Just one note</p>")).toEqual(
      [],
    );
  });

  it("finds active cue index via binary search", () => {
    const cues = [
      { startSec: 1, endSec: 5, speaker: "Host", text: "First" },
      { startSec: 5.5, endSec: 12, speaker: "Guest", text: "Second" },
      { startSec: 15, endSec: 20, speaker: "Host", text: "Third" },
    ];
    expect(findActiveCueIndex(cues, 0.5)).toBe(-1);
    expect(findActiveCueIndex(cues, 1)).toBe(0);
    expect(findActiveCueIndex(cues, 5.4)).toBe(0);
    expect(findActiveCueIndex(cues, 5.5)).toBe(1);
    expect(findActiveCueIndex(cues, 14.9)).toBe(1);
    expect(findActiveCueIndex(cues, 15)).toBe(2);
    expect(findActiveCueIndex(cues, 99)).toBe(2);
    expect(findActiveCueIndex([], 10)).toBe(-1);
  });

  it("parses cached podcast transcript HTML back into cues", () => {
    const html = `
      <section class="podcast-transcript">
        <p class="podcast-cue" data-start="1.500" data-end="5.000">
          <button type="button" class="podcast-ts" data-podcast-start="1">00:01</button>
          <span class="podcast-speaker">Host</span>
          <span class="podcast-text">Hello world.</span>
        </p>
        <p class="podcast-cue" data-start="6.000">
          <button type="button" class="podcast-ts" data-podcast-start="6">00:06</button>
          <span class="podcast-text">Second line.</span>
        </p>
      </section>
    `;
    expect(parseTranscriptCuesFromHtml(html)).toEqual([
      { startSec: 1.5, endSec: 5, speaker: "Host", text: "Hello world." },
      { startSec: 6, endSec: null, speaker: null, text: "Second line." },
    ]);
    expect(parseTranscriptCuesFromHtml("<p>Regular article</p>")).toEqual([]);
  });

  it("linkifies inline timestamps in show notes without touching links or code", () => {
    const html = `<p>Jump to [01:23] or 1:02:03, keep <a href="https://example.com/12:34">12:34</a> and <code>03:45</code> untouched.</p>`;
    const out = linkifyTimestampsInHtml(html);
    expect(out).toContain(
      '<button type="button" class="podcast-inline-ts" data-podcast-start="83">[01:23]</button>',
    );
    expect(out).toContain(
      '<button type="button" class="podcast-inline-ts" data-podcast-start="3723">1:02:03</button>',
    );
    expect(out).toContain('<a href="https://example.com/12:34">12:34</a>');
    expect(out).toContain("<code>03:45</code>");
  });

  it("extracts clean translated cue text without duplicating timestamps or speakers", () => {
    const html =
      '<p class="podcast-cue"><button class="podcast-ts">0:15</button> <span class="podcast-speaker">Alice</span> <span class="podcast-cue-text">欢迎来到节目。</span></p>';
    expect(extractTranslatedCueText(html)).toBe("欢迎来到节目。");
    expect(extractTranslatedCueText("纯文本译文")).toBe("纯文本译文");
    expect(extractTranslatedCueText("")).toBe("");
  });

  it("strips inline bracketed timestamps when disabled", () => {
    const html =
      "<p>Core thesis [01:23] explained in detail (1:02:03) with <code>[03:45]</code> kept.</p>";
    const out = stripInlineTimestampsInHtml(html);
    expect(out).not.toContain("[01:23]");
    expect(out).not.toContain("(1:02:03)");
    expect(out).toContain("<code>[03:45]</code>");
  });
});

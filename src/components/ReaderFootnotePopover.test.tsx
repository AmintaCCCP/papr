// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeRemainingMinutes,
  extractFootnoteData,
  isFootnoteLink,
} from "../lib/readerFootnote";
import { getReaderFootnoteCopy } from "../lib/readerFootnoteI18n";
import {
  type ActiveFootnoteState,
  ReaderFootnotePopover,
  ReaderFootnoteReturnBar,
} from "./ReaderFootnotePopover";

const openerMocks = vi.hoisted(() => ({
  openUrl: vi.fn(async () => undefined),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: openerMocks.openUrl,
}));

function makeRect(overrides: Partial<DOMRect> = {}): DOMRect {
  return {
    x: 120,
    y: 180,
    top: 180,
    left: 120,
    bottom: 200,
    right: 144,
    width: 24,
    height: 20,
    toJSON: () => ({}),
    ...overrides,
  } as DOMRect;
}

beforeEach(() => {
  openerMocks.openUrl.mockClear();
});

afterEach(() => {
  cleanup();
});

describe("readerFootnote utilities", () => {
  it("identifies common Markdown, Substack, and academic footnote references while ignoring TOC links", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <nav>
        <a id="toc-link" href="#section-1">1. Introduction</a>
      </nav>
      <h2 id="section-1">Introduction</h2>
      <p>
        Standard Markdown<sup id="fnref:1"><a id="md-fn" href="#fn:1">1</a></sup>,
        hyphen<a id="hyphen-fn" href="#fn-2">[2]</a>,
        numeric<a id="num-fn" href="#fn3">3</a>,
        role<a id="role-fn" role="doc-noteref" href="#custom-note">4</a>,
        epub<a id="epub-fn" epub:type="noteref" href="#epub-note">5</a>,
        sup wrapper<sup><a id="sup-fn" href="#note-item">6</a></sup>,
        sup pointing to heading<sup><a id="sup-heading" href="#section-1">§</a></sup>.
      </p>
      <ol>
        <li id="fn:1">First note.</li>
        <li id="fn-2">Second note.</li>
        <li id="fn3">Third note.</li>
        <li id="custom-note">Fourth note.</li>
        <li id="epub-note">Fifth note.</li>
        <li id="note-item">Sixth note.</li>
      </ol>
    `;

    const link = (id: string) =>
      container.querySelector<HTMLAnchorElement>(`#${id}`)!;

    expect(isFootnoteLink(link("toc-link"), "section-1", container)).toBe(
      false,
    );
    expect(isFootnoteLink(link("sup-heading"), "section-1", container)).toBe(
      false,
    );

    expect(isFootnoteLink(link("md-fn"), "fn:1", container)).toBe(true);
    expect(isFootnoteLink(link("hyphen-fn"), "fn-2", container)).toBe(true);
    expect(isFootnoteLink(link("num-fn"), "fn3", container)).toBe(true);
    expect(isFootnoteLink(link("role-fn"), "custom-note", container)).toBe(
      true,
    );
    expect(isFootnoteLink(link("epub-fn"), "epub-note", container)).toBe(true);
    expect(isFootnoteLink(link("sup-fn"), "note-item", container)).toBe(true);
  });

  it("extracts footnote text and inline links while stripping back-reference arrows", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <p>Body<sup><a id="ref-1" href="#fn-1">[1]</a></sup></p>
      <ol class="footnotes">
        <li id="fn-1">
          <p>
            Leveled compaction bounds overlap per <code>SSTable</code> level; see
            <a href="https://example.com/lsm">the paper</a>.
            <a href="#fnref-1" class="footnote-backref" role="doc-backlink">↩︎</a>
          </p>
        </li>
      </ol>
    `;

    const link = container.querySelector<HTMLAnchorElement>("#ref-1")!;
    const extracted = extractFootnoteData(link, "fn-1", container);
    expect(extracted).not.toBeNull();
    expect(extracted?.label).toBe("1");
    expect(extracted?.plainText).toContain("Leveled compaction bounds overlap");
    expect(extracted?.plainText).toContain("SSTable");
    expect(extracted?.plainText).toContain("the paper");
    expect(extracted?.plainText).not.toContain("↩");
    expect(
      extracted?.segments.some(
        (s) => s.kind === "link" && s.href === "https://example.com/lsm",
      ),
    ).toBe(true);
    expect(
      extracted?.segments.some(
        (s) => s.kind === "code" && s.text === "SSTable",
      ),
    ).toBe(true);
  });

  it("computes remaining reading minutes monotonically and hides for sub-minute articles", () => {
    expect(computeRemainingMinutes(0, 0)).toBeNull();
    expect(computeRemainingMinutes(0.5, 0.2)).toBeNull();
    expect(computeRemainingMinutes(12, 0)).toBe(12);
    expect(computeRemainingMinutes(12, 0.5)).toBe(6);
    expect(computeRemainingMinutes(12, 0.92)).toBe(1);
    expect(computeRemainingMinutes(12, 0.96)).toBe(0);
    expect(computeRemainingMinutes(12, 1)).toBe(0);
  });

  it("returns localized strings for zh, en, and ja", () => {
    const zh = getReaderFootnoteCopy("zh-CN");
    expect(zh.footnoteTitle("1")).toBe("脚注 1");
    expect(zh.jumpToEnd).toBe("跳至文末");
    expect(zh.returnToReading).toBe("返回原处");
    expect(zh.remainingMinutes(6)).toBe("剩余约 6 分钟");
    expect(zh.remainingMinutes(0)).toBe("即将读完");

    const en = getReaderFootnoteCopy("en-US");
    expect(en.footnoteTitle("2")).toBe("Footnote 2");
    expect(en.jumpToEnd).toBe("Jump to footnote");
    expect(en.returnToReading).toBe("Back to reading");
    expect(en.remainingMinutes(4)).toBe("~4 min left");
    expect(en.remainingMinutes(0)).toBe("Almost done");

    const ja = getReaderFootnoteCopy("ja");
    expect(ja.footnoteTitle("3")).toBe("脚注 3");
    expect(ja.jumpToEnd).toBe("文末へ移動");
    expect(ja.returnToReading).toBe("元の位置へ戻る");
    expect(ja.remainingMinutes(3)).toBe("残り約 3 分");
    expect(ja.remainingMinutes(0)).toBe("もうすぐ読了");
  });
});

describe("ReaderFootnotePopover", () => {
  function buildFixture(): ActiveFootnoteState {
    const anchor = document.createElement("a");
    anchor.href = "#fn-1";
    anchor.textContent = "[1]";
    document.body.appendChild(anchor);
    const targetEl = document.createElement("li");
    targetEl.id = "fn-1";
    targetEl.textContent = "Footnote explanation.";
    return {
      anchorEl: anchor,
      anchorRect: makeRect(),
      data: {
        id: "fn-1",
        label: "1",
        plainText: "Footnote explanation. See reference.",
        targetEl,
        segments: [
          { kind: "text", text: "Footnote explanation. " },
          {
            kind: "link",
            text: "See reference",
            href: "https://example.com/ref",
          },
        ],
      },
    };
  }

  it("renders with overlay contract, opens external links safely, and closes on Escape with focus restoration", () => {
    const fixture = buildFixture();
    const onClose = vi.fn();
    const onJumpToEnd = vi.fn();

    render(
      <ReaderFootnotePopover
        footnote={fixture}
        language="zh"
        onClose={onClose}
        onJumpToEnd={onJumpToEnd}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "脚注 1 预览" });
    expect(dialog.getAttribute("data-papr-overlay")).toBe("popover");
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(screen.getByText("脚注 1")).toBeTruthy();

    fireEvent.click(screen.getByText("See reference"));
    expect(openerMocks.openUrl).toHaveBeenCalledWith("https://example.com/ref");

    fireEvent.click(screen.getByRole("button", { name: "跳至文末" }));
    expect(onJumpToEnd).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(fixture.anchorEl);

    fixture.anchorEl.remove();
  });

  it("closes on outside click and ignores clicks inside the popover", () => {
    const fixture = buildFixture();
    const onClose = vi.fn();

    render(
      <ReaderFootnotePopover
        footnote={fixture}
        language="en"
        onClose={onClose}
        onJumpToEnd={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Footnote 1 preview" });
    fireEvent.mouseDown(dialog);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.mouseDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(1);

    fixture.anchorEl.remove();
  });

  it("renders ReaderFootnoteReturnBar and invokes return / dismiss callbacks", () => {
    const onReturn = vi.fn();
    const onDismiss = vi.fn();

    const { container } = render(
      <ReaderFootnoteReturnBar
        language="ja"
        hasBackToTop
        onReturn={onReturn}
        onDismiss={onDismiss}
      />,
    );

    expect(
      container.querySelector(".reader-footnote-return.above-back-to-top"),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "元の位置へ戻る" }));
    expect(onReturn).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "戻るバーを閉じる" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

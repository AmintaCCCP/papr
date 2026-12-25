// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({
  setSetting: vi.fn().mockResolvedValue(undefined),
  refreshTray: vi.fn().mockResolvedValue(undefined),
}));

import Lightbox from "./components/Lightbox";
import {
  Row,
  Segmented,
  Select,
  Slider,
  Toggle,
} from "./components/SettingsControls";
import { useFocusTrap } from "./hooks/useFocusTrap";
import { useHoverPopover } from "./hooks/useHoverPopover";
import { useOverlaySurface } from "./hooks/useOverlaySurface";
import { useTextSelectionTrigger } from "./hooks/useTextSelectionTrigger";
import i18n from "./i18n";
import { interleaveBilingualHtml } from "./lib/bilingualHtml";
import { applyHighlights } from "./lib/highlightDom";
import { normalizeBcp47Lang } from "./lib/lang";
import { resolveRowTranslation } from "./lib/rowTranslation";
import type { ArticleSummary, Highlight } from "./types";

function HoverHarness() {
  const {
    data,
    open,
    scheduleClose,
    enterPopover,
    leavePopover,
    resetDismissLatch,
  } = useHoverPopover<string>({ openDelayMs: 100, closeDelayMs: 150 });
  return (
    <div>
      <button
        type="button"
        onMouseEnter={() => open("Preview body", "k1")}
        onMouseLeave={() => {
          resetDismissLatch();
          scheduleClose();
        }}
      >
        Trigger
      </button>
      {data && (
        // biome-ignore lint/a11y/noStaticElementInteractions: test harness for WCAG 1.4.13 hoverable popover
        <div
          role="tooltip"
          onMouseEnter={enterPopover}
          onMouseLeave={leavePopover}
        >
          {data}
        </div>
      )}
    </div>
  );
}

function OverlayHarness({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useOverlaySurface({
    ref,
    open: true,
    onClose,
    dismissOnOutsideClick: true,
    deferOutside: false,
  });
  return (
    <div>
      <button type="button">Outside</button>
      <div ref={ref} role="dialog" aria-label="Test surface">
        <button type="button">Inside action</button>
      </div>
    </div>
  );
}

function SelectionTriggerHarness({
  mountKey,
  onSelect,
  onClear,
}: {
  mountKey: number;
  onSelect: () => void;
  onClear: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  useTextSelectionTrigger({
    containerRef,
    onSelect,
    onClear,
    mountKey,
    enabled: true,
  });
  return (
    <div key={mountKey} ref={containerRef} data-testid={`sel-host-${mountKey}`}>
      Selectable text
    </div>
  );
}

function PopoverSwapHarness({
  activeMenu,
}: {
  activeMenu: "chapters" | "sleep" | null;
}) {
  const popRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  useOverlaySurface({
    ref: popRef,
    open: activeMenu !== null,
    onClose: () => {},
    ignoreRef: barRef,
    trapKey: activeMenu,
  });
  return (
    <div ref={barRef}>
      <button type="button">Chapters Trigger</button>
      {activeMenu === "chapters" && (
        <div ref={popRef} role="menu" aria-label="Chapters">
          <button type="button" role="menuitem">
            Chapter 1
          </button>
        </div>
      )}
      {activeMenu === "sleep" && (
        <div ref={popRef} role="menu" aria-label="Sleep timer">
          <button type="button" role="menuitem">
            15 min
          </button>
        </div>
      )}
    </div>
  );
}

function PausedTrapHarness({
  paused,
  open,
}: {
  paused: boolean;
  open: boolean;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef, open, { paused });
  return open ? (
    <div ref={dialogRef} role="dialog" aria-label="Criteria">
      <button type="button">Criteria Action</button>
    </div>
  ) : null;
}

function FocusTrapLifecycleHarness() {
  const [open, setOpen] = useState(false);
  const [paused, setPaused] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Open Criteria
      </button>
      <button type="button" onClick={() => setPaused((p) => !p)}>
        Toggle Pause
      </button>
      <button type="button" onClick={() => setOpen(false)}>
        Close Criteria
      </button>
      <PausedTrapHarness open={open} paused={paused} />
    </div>
  );
}

describe("Desktop accessibility hardening", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("en");
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("useHoverPopover stays open when pointer crosses to popover and dismisses on Escape with latch", () => {
    vi.useFakeTimers();
    render(<HoverHarness />);
    const trigger = screen.getByRole("button", { name: "Trigger" });

    fireEvent.mouseEnter(trigger);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(screen.getByRole("tooltip").textContent).toBe("Preview body");

    // Leave trigger and enter popover within 150ms grace window -> stays open.
    fireEvent.mouseLeave(trigger);
    act(() => {
      vi.advanceTimersByTime(80);
    });
    fireEvent.mouseEnter(screen.getByRole("tooltip"));
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.getByRole("tooltip")).toBeTruthy();

    // Pressing Escape dismisses immediately.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();

    // Re-entering without leaving first is latched; leaving clears the latch.
    fireEvent.mouseEnter(trigger);
    act(() => {
      vi.advanceTimersByTime(120);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();

    fireEvent.mouseLeave(trigger);
    fireEvent.mouseEnter(trigger);
    act(() => {
      vi.advanceTimersByTime(120);
    });
    expect(screen.getByRole("tooltip")).toBeTruthy();
  });

  it("normalizeBcp47Lang, interleaveBilingualHtml, and resolveRowTranslation emit valid BCP 47 lang attributes", () => {
    expect(normalizeBcp47Lang("zh-CN")).toBe("zh-CN");
    expect(normalizeBcp47Lang("zh_Hans")).toBe("zh-CN");
    expect(normalizeBcp47Lang("sr_latn_rs")).toBe("sr-Latn-RS");
    expect(normalizeBcp47Lang("en")).toBe("en");
    expect(normalizeBcp47Lang("  ")).toBeUndefined();
    expect(normalizeBcp47Lang("invalid lang!")).toBeUndefined();

    const interleaved = interleaveBilingualHtml(
      "<p>Original paragraph.</p>",
      { b0: "翻译段落。" },
      "zh-CN",
    );
    const doc = new DOMParser().parseFromString(interleaved, "text/html");
    const orig = doc.querySelector("p:not(.papr-bilingual-tr)");
    const tr = doc.querySelector(".papr-bilingual-tr");
    expect(orig?.getAttribute("lang")).toBeNull();
    expect(tr?.getAttribute("lang")).toBe("zh-CN");

    const baseArticle = {
      id: 1,
      feedId: 1,
      feedTitle: "Feed",
      title: "Original title",
      snippet: "Original snippet",
      publishedAt: 0,
      isRead: false,
      isStarred: false,
      readLater: false,
      translatedTitle: "翻译标题",
      translatedSnippet: "翻译摘要",
      translatedLang: "zh-CN",
    } as unknown as ArticleSummary;

    const translated = resolveRowTranslation(
      baseArticle,
      {
        articleId: 1,
        engine: "ai",
        sourceTitle: "Original title",
        sourceSnippet: "Original snippet",
        status: "done",
        title: "翻译标题",
        snippet: "翻译摘要",
        lang: "zh-CN",
      },
      "auto",
      "Unknown",
      false,
    );
    expect(translated.titleLang).toBe("zh-CN");
    expect(translated.snippetLang).toBe("zh-CN");

    const untranslated = resolveRowTranslation(
      baseArticle,
      undefined,
      "off",
      "Unknown",
      false,
    );
    expect(untranslated.titleLang).toBeUndefined();
    expect(untranslated.snippetLang).toBeUndefined();
  });

  it("applyHighlights makes the first mark of each highlight keyboard-focusable with role and aria-label", () => {
    const root = document.createElement("div");
    root.innerHTML = "<p>Hello brave new world</p>";
    const hl: Highlight = {
      id: 42,
      articleId: 1,
      quote: "brave new",
      prefix: "Hello ",
      suffix: " world",
      textOffset: 6,
      color: "yellow",
      note: "",
      createdAt: "2026-01-01T00:00:00Z",
    };

    applyHighlights(root, [hl], (h) => `Highlight: ${h.quote}`);

    const mark = root.querySelector("mark[data-hl='42']");
    expect(mark).toBeTruthy();
    expect(mark?.getAttribute("tabindex")).toBe("0");
    expect(mark?.getAttribute("role")).toBe("button");
    expect(mark?.getAttribute("aria-label")).toBe("Highlight: brave new");
  });

  it("Lightbox preserves image alt, exposes modal dialog semantics, and supports single-pointer zoom/pan/reset", () => {
    const onClose = vi.fn();
    render(
      <Lightbox
        items={[
          { src: "https://example.com/a.png", alt: "Architecture diagram" },
          { src: "https://example.com/b.png", alt: "Second chart" },
        ]}
        index={0}
        onClose={onClose}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const img = screen.getByRole("img", { name: "Architecture diagram" });
    expect(img.getAttribute("src")).toBe("https://example.com/a.png");

    // Zoom in via single-pointer toolbar button
    const zoomIn = screen.getByRole("button", { name: /zoom in/i });
    const resetBtn = screen.getByRole("button", { name: /reset zoom/i });
    expect(resetBtn.textContent).toBe("100%");
    fireEvent.click(zoomIn);
    expect(resetBtn.textContent).toBe("125%");

    // Reset via toolbar button
    fireEvent.click(resetBtn);
    expect(resetBtn.textContent).toBe("100%");

    // Keyboard '+' zooms in and '0' resets
    fireEvent.keyDown(window, { key: "+" });
    expect(resetBtn.textContent).toBe("125%");
    fireEvent.keyDown(window, { key: "0" });
    expect(resetBtn.textContent).toBe("100%");

    // Escape closes Lightbox
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("SettingsControls Row wires accessible names and descriptions via SettingsRowContext even for wrapped controls", () => {
    render(
      <div>
        <Row label="Enable feature" desc="Turns on the feature">
          <div>
            <Toggle checked={false} onChange={() => {}} />
          </div>
        </Row>
        <Row label="Theme mode" desc="Choose light or dark">
          <div>
            <Select
              value="light"
              options={[
                { value: "light", label: "Light" },
                { value: "dark", label: "Dark" },
              ]}
              onChange={() => {}}
            />
          </div>
        </Row>
        <Row label="Font size" desc="Adjust size">
          <div>
            <Slider value={16} min={12} max={24} onChange={() => {}} />
          </div>
        </Row>
        <Row label="Alignment">
          <Segmented
            value="left"
            options={[
              { value: "left", label: "Left" },
              { value: "justify", label: "Justify" },
            ]}
            onChange={() => {}}
          />
        </Row>
      </div>,
    );

    const toggle = screen.getByRole("checkbox", { name: "Enable feature" });
    expect(toggle.getAttribute("aria-describedby")).toBeTruthy();

    const select = screen.getByRole("combobox", { name: "Theme mode" });
    expect(select.getAttribute("aria-describedby")).toBeTruthy();

    const slider = screen.getByRole("slider", { name: "Font size" });
    expect(slider.getAttribute("aria-describedby")).toBeTruthy();

    const group = screen.getByRole("group", { name: "Alignment" });
    expect(group).toBeTruthy();
  });

  it("useOverlaySurface dismisses on outside click and Escape", () => {
    const onClose = vi.fn();
    render(<OverlayHarness onClose={onClose} />);

    fireEvent.mouseDown(screen.getByRole("button", { name: "Outside" }));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("useTextSelectionTrigger re-attaches on mountKey change, ignores macOS Ctrl+Click, and handles ContextMenu key", () => {
    vi.useFakeTimers();
    const onSelect = vi.fn();
    const onClear = vi.fn();
    const { rerender } = render(
      <SelectionTriggerHarness
        mountKey={1}
        onSelect={onSelect}
        onClear={onClear}
      />,
    );

    const firstHost = screen.getByTestId("sel-host-1");
    // macOS Ctrl+Click context menu gesture must not trigger selection toolbar.
    fireEvent.mouseUp(firstHost, { button: 0, ctrlKey: true });
    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(onSelect).not.toHaveBeenCalled();

    // Primary mouseup triggers onSelect.
    fireEvent.mouseUp(firstHost, { button: 0 });
    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(onSelect).toHaveBeenCalledTimes(1);

    // Remounting with new mountKey re-attaches listeners to the new DOM node.
    rerender(
      <SelectionTriggerHarness
        mountKey={2}
        onSelect={onSelect}
        onClear={onClear}
      />,
    );
    const secondHost = screen.getByTestId("sel-host-2");
    fireEvent.mouseUp(secondHost, { button: 0 });
    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(onSelect).toHaveBeenCalledTimes(2);

    // ContextMenu key triggers selection check; collapsed selection does not arm onClear.
    fireEvent.keyUp(secondHost, { key: "ContextMenu" });
    expect(onSelect).toHaveBeenCalledTimes(3);
    fireEvent(document, new Event("selectionchange"));
    expect(onClear).not.toHaveBeenCalled();
  });

  it("useOverlaySurface moves focus into newly swapped popover when trapKey changes while open", () => {
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([
      { width: 100, height: 24 },
    ] as unknown as DOMRectList);
    const { rerender } = render(<PopoverSwapHarness activeMenu="chapters" />);
    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: "Chapter 1" }),
    );

    rerender(<PopoverSwapHarness activeMenu="sleep" />);
    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: "15 min" }),
    );
  });

  it("useFocusTrap paused mode preserves original restore target across pause/resume", () => {
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([
      { width: 100, height: 24 },
    ] as unknown as DOMRectList);
    render(<FocusTrapLifecycleHarness />);
    const openBtn = screen.getByRole("button", { name: "Open Criteria" });
    openBtn.focus();
    fireEvent.click(openBtn);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Criteria Action" }),
    );

    // Pause (simulating nested ConfirmDialog opening) -> must NOT restore focus to openBtn.
    fireEvent.click(screen.getByRole("button", { name: "Toggle Pause" }));
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Criteria Action" }),
    );

    // Resume (simulating ConfirmDialog cancelled) -> then close -> restores original openBtn.
    fireEvent.click(screen.getByRole("button", { name: "Toggle Pause" }));
    fireEvent.click(screen.getByRole("button", { name: "Close Criteria" }));
    expect(document.activeElement).toBe(openBtn);
  });

  it("SettingsControls Row does not put aria-label on wrapper div or dangling htmlFor on Segmented", () => {
    const { container } = render(
      <div>
        <Row label="Wrapped control" desc="Desc text">
          <div className="wrapper-box">
            <Toggle checked={false} onChange={() => {}} />
          </div>
        </Row>
        <Row label="Segmented group">
          <Segmented
            value="a"
            options={[
              { value: "a", label: "A" },
              { value: "b", label: "B" },
            ]}
            onChange={() => {}}
          />
        </Row>
      </div>,
    );

    const wrapper = container.querySelector(".wrapper-box")!;
    expect(wrapper.getAttribute("aria-label")).toBeNull();
    expect(wrapper.getAttribute("aria-describedby")).toBeNull();

    const rows = container.querySelectorAll(".settings-row");
    expect(rows[0].querySelector("label")).toBeNull();
    expect(rows[1].querySelector("label")).toBeNull();
  });

  it("Lightbox shifts focus off zoomReset button when resetting to 100% disables it", () => {
    render(
      <Lightbox
        items={[{ src: "https://example.com/a.png", alt: "A" }]}
        index={0}
        onClose={() => {}}
      />,
    );
    const zoomIn = screen.getByRole("button", { name: /zoom in/i });
    const resetBtn = screen.getByRole("button", { name: /reset zoom/i });
    fireEvent.click(zoomIn);
    resetBtn.focus();
    fireEvent.click(resetBtn);
    expect((resetBtn as HTMLButtonElement).disabled).toBe(true);
    expect(document.activeElement).toBe(zoomIn);
  });
});

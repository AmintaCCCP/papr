// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { registerOverlayEscape } from "../lib/overlay";
import { type AudioTrack, usePlayer } from "../player";
import ConfirmDialog from "./ConfirmDialog";
import PodcastSelectionBar from "./PodcastSelectionBar";

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    setSetting: vi.fn(async () => undefined),
    refreshTray: vi.fn(async () => undefined),
  };
});

const audioTrack: AudioTrack = {
  kind: "audio",
  articleId: 42,
  feedId: 3,
  title: "Episode 42",
  feedTitle: "Design Pod",
  src: "https://example.com/ep42.mp3",
};

function SelectionHost({
  timestampSec = 5025,
  text = "Selected podcast phrase near right edge",
  showDialog = false,
  onCloseDialog = () => {},
}: {
  timestampSec?: number | null;
  text?: string;
  showDialog?: boolean;
  onCloseDialog?: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={containerRef} className="podcast-transcript-shell">
      <div
        className="podcast-cue"
        data-cue-start={
          timestampSec !== null ? String(timestampSec) : undefined
        }
      >
        <p className="podcast-cue-text">{text}</p>
      </div>
      <PodcastSelectionBar
        containerRef={containerRef}
        articleId={42}
        articleTitle="Episode 42"
        audioTrack={audioTrack}
      />
      {showDialog && (
        <ConfirmDialog
          title="Confirm"
          message="Are you sure?"
          confirmLabel="OK"
          onConfirm={() => {}}
          onClose={onCloseDialog}
        />
      )}
    </div>
  );
}

function mockSelection(
  node: Node,
  rangeRect: { left: number; top: number; width: number; height: number },
) {
  const range = document.createRange();
  range.selectNodeContents(node);
  range.getBoundingClientRect = () =>
    ({
      ...rangeRect,
      right: rangeRect.left + rangeRect.width,
      bottom: rangeRect.top + rangeRect.height,
      x: rangeRect.left,
      y: rangeRect.top,
      toJSON: () => ({}),
    }) as DOMRect;

  const sel = window.getSelection();
  if (!sel) throw new Error("window.getSelection unavailable");
  sel.removeAllRanges();
  sel.addRange(range);
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  usePlayer.setState({
    track: null,
    playing: false,
    currentTime: 0,
    seekTarget: null,
    seekRevision: 0,
  });
});

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
  cleanup();
});

describe("PodcastSelectionBar", () => {
  it("clamps horizontally using measured rendered width so wide Replay timestamps never clip at the right edge", async () => {
    // Mock rendered toolbar width > 260px (e.g. Explain + Translate + Replay 1:23:45 = 340px)
    const barWidth = 340;
    const containerWidth = 500;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.classList.contains("podcast-selection-bar")) {
          return {
            left: 0,
            top: 0,
            width: barWidth,
            height: 34,
            right: barWidth,
            bottom: 34,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          } as DOMRect;
        }
        if (this.classList.contains("podcast-transcript-shell")) {
          return {
            left: 100,
            top: 200,
            width: containerWidth,
            height: 600,
            right: 100 + containerWidth,
            bottom: 800,
            x: 100,
            y: 200,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return {
          left: 0,
          top: 0,
          width: 0,
          height: 0,
          right: 0,
          bottom: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      },
    );

    const { container } = render(<SelectionHost timestampSec={5025} />);
    const shell = container.querySelector<HTMLElement>(
      ".podcast-transcript-shell",
    );
    const para = container.querySelector<HTMLElement>(".podcast-cue-text");
    if (!shell || !para || !para.firstChild) {
      throw new Error("missing fixture elements");
    }

    // Select text near the right edge of the 500px container (left: 100..600)
    mockSelection(para.firstChild, {
      left: 520,
      top: 300,
      width: 60,
      height: 18,
    });

    await act(async () => {
      fireEvent.mouseUp(shell);
      await new Promise((r) => window.setTimeout(r, 10));
    });

    const bar = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(".podcast-selection-bar");
      if (!el) throw new Error("selection bar not mounted");
      return el;
    });

    expect(bar.getAttribute("data-papr-overlay")).toBe("popover");
    expect(bar.textContent).toContain("1:23:45");
    // containerWidth (500) - barWidth (340) - margin (8) = 152px
    expect(bar.style.left).toBe("152px");
  });

  it("pins left to container margin on narrow viewports where the bar exceeds container width", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.classList.contains("podcast-selection-bar")) {
          return {
            left: 0,
            top: 0,
            width: 340,
            height: 34,
            right: 340,
            bottom: 34,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          } as DOMRect;
        }
        if (this.classList.contains("podcast-transcript-shell")) {
          return {
            left: 0,
            top: 0,
            width: 300,
            height: 600,
            right: 300,
            bottom: 600,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return {
          left: 0,
          top: 0,
          width: 0,
          height: 0,
          right: 0,
          bottom: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      },
    );

    const { container } = render(<SelectionHost timestampSec={5025} />);
    const shell = container.querySelector<HTMLElement>(
      ".podcast-transcript-shell",
    );
    const para = container.querySelector<HTMLElement>(".podcast-cue-text");
    if (!shell || !para || !para.firstChild) {
      throw new Error("missing fixture elements");
    }

    mockSelection(para.firstChild, {
      left: 220,
      top: 120,
      width: 60,
      height: 18,
    });

    await act(async () => {
      fireEvent.mouseUp(shell);
      await new Promise((r) => window.setTimeout(r, 10));
    });

    const bar = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(".podcast-selection-bar");
      if (!el) throw new Error("selection bar not mounted");
      return el;
    });

    expect(bar.style.left).toBe("8px");
  });

  it("ignores IME Escape and dismisses via capture-phase registerOverlayEscape without triggering bubble-phase listeners", async () => {
    const { container } = render(<SelectionHost timestampSec={120} />);
    const shell = container.querySelector<HTMLElement>(
      ".podcast-transcript-shell",
    );
    const para = container.querySelector<HTMLElement>(".podcast-cue-text");
    if (!shell || !para || !para.firstChild) {
      throw new Error("missing fixture elements");
    }

    mockSelection(para.firstChild, {
      left: 40,
      top: 100,
      width: 80,
      height: 18,
    });

    await act(async () => {
      fireEvent.mouseUp(shell);
      await new Promise((r) => window.setTimeout(r, 10));
    });

    const toolbar = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(".podcast-selection-bar");
      if (!el) throw new Error("selection bar not mounted");
      return el;
    });
    expect(toolbar.getAttribute("data-papr-overlay")).toBe("popover");

    // IME-composing Escape must not close the toolbar.
    fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    expect(container.querySelector(".podcast-selection-bar")).toBeTruthy();

    const keyCode229Ev = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
      bubbles: true,
    });
    Object.defineProperty(keyCode229Ev, "keyCode", { value: 229 });
    window.dispatchEvent(keyCode229Ev);
    expect(container.querySelector(".podcast-selection-bar")).toBeTruthy();

    const bubbleListener = vi.fn();
    window.addEventListener("keydown", bubbleListener);
    const escEv = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    try {
      await act(async () => {
        window.dispatchEvent(escEv);
      });
    } finally {
      window.removeEventListener("keydown", bubbleListener);
    }

    expect(escEv.defaultPrevented).toBe(true);
    expect(container.querySelector(".podcast-selection-bar")).toBeNull();
    expect(bubbleListener).not.toHaveBeenCalled();
  });

  it("retains Shift-key selection updates on keyup", async () => {
    const { container } = render(<SelectionHost timestampSec={42} />);
    const shell = container.querySelector<HTMLElement>(
      ".podcast-transcript-shell",
    );
    const para = container.querySelector<HTMLElement>(".podcast-cue-text");
    if (!shell || !para || !para.firstChild) {
      throw new Error("missing fixture elements");
    }

    mockSelection(para.firstChild, {
      left: 120,
      top: 100,
      width: 140,
      height: 20,
    });

    fireEvent.keyUp(shell, { key: "ArrowRight", shiftKey: true });

    await waitFor(() => {
      expect(container.querySelector(".podcast-selection-bar")).toBeTruthy();
    });
  });

  it("defers Escape to a higher-priority overlay registered after PodcastSelectionBar", async () => {
    const { container } = render(<SelectionHost timestampSec={120} />);
    const shell = container.querySelector<HTMLElement>(
      ".podcast-transcript-shell",
    );
    const para = container.querySelector<HTMLElement>(".podcast-cue-text");
    if (!shell || !para || !para.firstChild) {
      throw new Error("missing fixture elements");
    }

    mockSelection(para.firstChild, {
      left: 40,
      top: 100,
      width: 80,
      height: 18,
    });

    await act(async () => {
      fireEvent.mouseUp(shell);
      await new Promise((r) => window.setTimeout(r, 10));
    });

    await waitFor(() => {
      expect(container.querySelector(".podcast-selection-bar")).toBeTruthy();
    });

    const topModalClose = vi.fn();
    const unregisterTop = registerOverlayEscape(topModalClose);
    try {
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    } finally {
      unregisterTop();
    }

    expect(topModalClose).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".podcast-selection-bar")).toBeTruthy();
  });

  it("respects LIFO Escape order when a modal is opened above PodcastSelectionBar", async () => {
    const closeDialog = vi.fn();
    const { container, rerender } = render(<SelectionHost timestampSec={42} />);
    const shell = container.querySelector<HTMLElement>(
      ".podcast-transcript-shell",
    );
    const para = container.querySelector<HTMLElement>(".podcast-cue-text");
    if (!shell || !para || !para.firstChild) {
      throw new Error("missing fixture elements");
    }

    mockSelection(para.firstChild, {
      left: 120,
      top: 100,
      width: 140,
      height: 20,
    });

    fireEvent.mouseUp(shell);
    await waitFor(() => {
      expect(container.querySelector(".podcast-selection-bar")).toBeTruthy();
    });

    rerender(
      <SelectionHost
        timestampSec={42}
        showDialog
        onCloseDialog={closeDialog}
      />,
    );

    // First Escape closes only the topmost dialog, leaving PodcastSelectionBar open.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(closeDialog).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".podcast-selection-bar")).toBeTruthy();

    // Unmount dialog, then second Escape closes PodcastSelectionBar.
    rerender(<SelectionHost timestampSec={42} showDialog={false} />);
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(container.querySelector(".podcast-selection-bar")).toBeNull();
  });
});

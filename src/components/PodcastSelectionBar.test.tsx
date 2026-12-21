// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import ConfirmDialog from "./ConfirmDialog";
import PodcastSelectionBar from "./PodcastSelectionBar";

function TestHost({ showDialog = false, onCloseDialog = () => {} }) {
  const containerRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={containerRef} data-testid="transcript-container">
      <p data-cue-start="42">
        <span data-testid="cue-text">
          Editorial quiet transcript cue for selection testing.
        </span>
      </p>
      <PodcastSelectionBar
        containerRef={containerRef}
        articleId={301}
        articleTitle="Podcast Episode"
        audioTrack={null}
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

function selectTextInNode(node: Node, text: string) {
  const range = document.createRange();
  range.selectNodeContents(node);
  range.getBoundingClientRect = () =>
    ({
      top: 100,
      left: 120,
      right: 260,
      bottom: 120,
      width: 140,
      height: 20,
      x: 120,
      y: 100,
      toJSON: () => ({}),
    }) as DOMRect;

  const sel = {
    isCollapsed: false,
    rangeCount: 1,
    toString: () => text,
    getRangeAt: () => range,
    removeAllRanges: vi.fn(),
  } as unknown as Selection;

  vi.spyOn(window, "getSelection").mockReturnValue(sel);
  return sel;
}

describe("PodcastSelectionBar overlay contract", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders with data-papr-overlay, ignores IME Escape, and closes via capture-phase Escape", async () => {
    const bubbleEscape = vi.fn();
    const onBubble = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        bubbleEscape();
      }
    };
    window.addEventListener("keydown", onBubble);

    const { container, getByTestId } = render(<TestHost />);
    const host = getByTestId("transcript-container");
    const cueText = getByTestId("cue-text");
    selectTextInNode(cueText, "Editorial quiet transcript");

    await act(async () => {
      fireEvent.mouseUp(host);
      await new Promise((r) => setTimeout(r, 0));
    });

    const toolbar = container.querySelector(
      ".podcast-selection-bar",
    ) as HTMLElement | null;
    expect(toolbar).toBeTruthy();
    expect(toolbar?.getAttribute("data-papr-overlay")).toBe("popover");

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

    // Normal Escape closes the toolbar in capture phase and prevents default.
    bubbleEscape.mockClear();
    const escEv = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
      bubbles: true,
    });
    act(() => {
      window.dispatchEvent(escEv);
    });

    expect(escEv.defaultPrevented).toBe(true);
    expect(bubbleEscape).not.toHaveBeenCalled();
    expect(container.querySelector(".podcast-selection-bar")).toBeNull();

    window.removeEventListener("keydown", onBubble);
  });

  it("retains Shift-key selection updates on keyup", async () => {
    const { container, getByTestId } = render(<TestHost />);
    const host = getByTestId("transcript-container");
    const cueText = getByTestId("cue-text");
    selectTextInNode(cueText, "Editorial quiet");

    fireEvent.keyUp(host, { key: "ArrowRight", shiftKey: true });

    await waitFor(() => {
      expect(container.querySelector(".podcast-selection-bar")).toBeTruthy();
    });
  });

  it("respects LIFO Escape order when a modal is opened above PodcastSelectionBar", async () => {
    const closeDialog = vi.fn();
    const { container, getByTestId, rerender } = render(<TestHost />);
    const host = getByTestId("transcript-container");
    const cueText = getByTestId("cue-text");
    selectTextInNode(cueText, "Editorial quiet");

    fireEvent.mouseUp(host);
    await waitFor(() => {
      expect(container.querySelector(".podcast-selection-bar")).toBeTruthy();
    });

    rerender(<TestHost showDialog onCloseDialog={closeDialog} />);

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
    rerender(<TestHost showDialog={false} />);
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

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createElement, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AnchoredPopoverPosition,
  useAnchoredPopover,
} from "./useAnchoredPopover";

interface HarnessProps {
  open: boolean;
  onClose: () => void;
  fallbackWidth?: number;
  fallbackHeight?: number;
  viewportMargin?: number;
  offsetY?: number;
  anchorRect?: Partial<DOMRect>;
  popoverSize?: { width: number; height: number };
  stopPropagationOnOutside?: boolean;
  onPosition?: (pos: AnchoredPopoverPosition) => void;
}

function makeDomRect(partial: Partial<DOMRect> = {}): DOMRect {
  const left = partial.left ?? 360;
  const top = partial.top ?? 12;
  const width = partial.width ?? 40;
  const height = partial.height ?? 32;
  const right = partial.right ?? left + width;
  const bottom = partial.bottom ?? top + height;
  return {
    x: left,
    y: top,
    left,
    top,
    right,
    bottom,
    width,
    height,
    toJSON: () => ({}),
  };
}

function PopoverHarness({
  open,
  onClose,
  fallbackWidth = 312,
  fallbackHeight = 360,
  viewportMargin,
  offsetY,
  anchorRect,
  popoverSize,
  stopPropagationOnOutside = false,
  onPosition,
}: HarnessProps) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const pos = useAnchoredPopover({
    open,
    anchorRef,
    popoverRef,
    onClose,
    fallbackWidth,
    fallbackHeight,
    viewportMargin,
    offsetY,
  });

  onPosition?.(pos);

  return createElement(
    "div",
    null,
    createElement(
      "button",
      {
        type: "button",
        "data-testid": "outside",
        onMouseDown: stopPropagationOnOutside
          ? (e: React.MouseEvent) => e.stopPropagation()
          : undefined,
      },
      "Outside",
    ),
    createElement(
      "button",
      {
        type: "button",
        "data-testid": "anchor",
        ref: (el: HTMLButtonElement | null) => {
          anchorRef.current = el;
          if (el) {
            el.getBoundingClientRect = () => makeDomRect(anchorRect);
          }
        },
      },
      "Anchor",
    ),
    open
      ? createElement(
          "div",
          {
            "data-testid": "popover",
            role: "dialog",
            style: { left: pos.left, top: pos.top },
            ref: (el: HTMLDivElement | null) => {
              popoverRef.current = el;
              if (el && popoverSize) {
                Object.defineProperty(el, "offsetWidth", {
                  configurable: true,
                  value: popoverSize.width,
                });
                Object.defineProperty(el, "offsetHeight", {
                  configurable: true,
                  value: popoverSize.height,
                });
              }
            },
          },
          createElement(
            "button",
            { type: "button", "data-testid": "inside" },
            "Inside",
          ),
        )
      : null,
  );
}

const originalInnerWidth = window.innerWidth;
const originalInnerHeight = window.innerHeight;
const originalResizeObserver = globalThis.ResizeObserver;

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: width,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    value: height,
  });
}

beforeEach(() => {
  setViewport(1024, 768);
});

afterEach(() => {
  cleanup();
  setViewport(originalInnerWidth, originalInnerHeight);
  globalThis.ResizeObserver = originalResizeObserver;
});

describe("useAnchoredPopover", () => {
  it("computes right-aligned, viewport-clamped coordinates using fallback and measured sizes", () => {
    let latest: AnchoredPopoverPosition = { left: 0, top: 0 };

    // Anchor near the left edge: rect.right (100) - fallbackWidth (312) = -212 -> clamped to margin 10.
    // Anchor near the bottom edge: rect.bottom (700) + 8 = 708 -> clamped to 768 - 360 - 10 = 398.
    const { rerender } = render(
      createElement(PopoverHarness, {
        open: true,
        onClose: vi.fn(),
        fallbackWidth: 312,
        fallbackHeight: 360,
        anchorRect: { left: 60, right: 100, top: 668, bottom: 700 },
        onPosition: (p) => {
          latest = p;
        },
      }),
    );

    expect(latest).toEqual({ left: 10, top: 398 });

    // With measured offsetWidth/offsetHeight and room on both axes.
    rerender(
      createElement(PopoverHarness, {
        open: true,
        onClose: vi.fn(),
        fallbackWidth: 312,
        fallbackHeight: 360,
        anchorRect: { left: 460, right: 500, top: 20, bottom: 52 },
        popoverSize: { width: 280, height: 200 },
        onPosition: (p) => {
          latest = p;
        },
      }),
    );

    // Trigger recalculation via resize so the new anchorRect/popoverSize is sampled.
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });

    expect(latest).toEqual({ left: 220, top: 60 });
  });

  it("recalculates position on window resize and ResizeObserver notifications, and disconnects on close", () => {
    let observerCallback: ResizeObserverCallback | null = null;
    const observe = vi.fn();
    const disconnect = vi.fn();

    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCallback = cb;
      }
      observe = observe;
      unobserve = vi.fn();
      disconnect = disconnect;
    }

    globalThis.ResizeObserver =
      MockResizeObserver as unknown as typeof ResizeObserver;

    let latest: AnchoredPopoverPosition = { left: 0, top: 0 };
    const { rerender } = render(
      createElement(PopoverHarness, {
        open: true,
        onClose: vi.fn(),
        fallbackWidth: 300,
        fallbackHeight: 200,
        anchorRect: { left: 860, right: 900, top: 20, bottom: 50 },
        onPosition: (p) => {
          latest = p;
        },
      }),
    );

    expect(observe).toHaveBeenCalledTimes(1);
    expect(latest).toEqual({ left: 600, top: 58 });

    // Shrink viewport and fire window resize -> left clamps to 400 - 300 - 10 = 90.
    setViewport(400, 768);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(latest).toEqual({ left: 90, top: 58 });

    // Expand viewport back and trigger ResizeObserver callback -> left returns to 600.
    setViewport(1024, 768);
    act(() => {
      observerCallback?.([], {} as ResizeObserver);
    });
    expect(latest).toEqual({ left: 600, top: 58 });

    // Closing disconnects the observer.
    rerender(
      createElement(PopoverHarness, {
        open: false,
        onClose: vi.fn(),
        fallbackWidth: 300,
        fallbackHeight: 200,
        onPosition: (p) => {
          latest = p;
        },
      }),
    );
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("works safely when ResizeObserver is undefined", () => {
    // @ts-expect-error simulating environment without ResizeObserver
    globalThis.ResizeObserver = undefined;

    let latest: AnchoredPopoverPosition = { left: 0, top: 0 };
    expect(() =>
      render(
        createElement(PopoverHarness, {
          open: true,
          onClose: vi.fn(),
          fallbackWidth: 300,
          fallbackHeight: 200,
          anchorRect: { left: 460, right: 500, top: 20, bottom: 50 },
          onPosition: (p) => {
            latest = p;
          },
        }),
      ),
    ).not.toThrow();
    expect(latest).toEqual({ left: 200, top: 58 });
  });

  it("dismisses on Escape and restores focus to anchorRef.current", () => {
    const onClose = vi.fn();
    const { getByTestId } = render(
      createElement(PopoverHarness, {
        open: true,
        onClose,
      }),
    );

    const inside = getByTestId("inside");
    const anchor = getByTestId("anchor");
    inside.focus();
    expect(document.activeElement).toBe(inside);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(anchor);
  });

  it("ignores clicks inside popover or anchor and closes immediately on capture-phase outside clicks", () => {
    const onClose = vi.fn();
    const { getByTestId } = render(
      createElement(PopoverHarness, {
        open: true,
        onClose,
        stopPropagationOnOutside: true,
      }),
    );

    fireEvent.mouseDown(getByTestId("inside"));
    fireEvent.mouseDown(getByTestId("anchor"));
    expect(onClose).not.toHaveBeenCalled();

    // Even with stopPropagation on the outside target, capture-phase mousedown closes.
    fireEvent.mouseDown(getByTestId("outside"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("skips listeners when open is false and cleans up when toggling closed", () => {
    const onClose = vi.fn();
    const { getByTestId, rerender } = render(
      createElement(PopoverHarness, {
        open: false,
        onClose,
      }),
    );

    fireEvent.mouseDown(getByTestId("outside"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    rerender(
      createElement(PopoverHarness, {
        open: true,
        onClose,
      }),
    );
    fireEvent.mouseDown(getByTestId("outside"));
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      createElement(PopoverHarness, {
        open: false,
        onClose,
      }),
    );
    fireEvent.mouseDown(getByTestId("outside"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

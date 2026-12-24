// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useEffect, useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerOverlayEscape } from "../lib/overlay";
import { type UseDismissOptions, useDismiss } from "./useDismiss";

function DismissHarness({
  onClose,
  options,
  attachRef = true,
  stopPropagationOnOutside = false,
}: {
  onClose: () => void;
  options?: UseDismissOptions;
  attachRef?: boolean;
  stopPropagationOnOutside?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(ref, onClose, options);

  return (
    <div>
      <button
        type="button"
        data-testid="outside"
        onMouseDown={
          stopPropagationOnOutside ? (e) => e.stopPropagation() : undefined
        }
      >
        Outside
      </button>
      <div ref={attachRef ? ref : undefined} data-testid="popover">
        <button type="button" data-testid="inside">
          Inside
        </button>
      </div>
    </div>
  );
}

function EscapeLayer({ onEscape }: { onEscape: () => void }) {
  useEffect(() => registerOverlayEscape(onEscape), [onEscape]);
  return <div data-testid="upper-layer" />;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useDismiss", () => {
  it("toggles listeners cleanly via the enabled option", () => {
    const onClose = vi.fn();
    const { getByTestId, rerender } = render(
      <DismissHarness
        onClose={onClose}
        options={{ enabled: false, defer: false }}
      />,
    );

    fireEvent.mouseDown(getByTestId("outside"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    rerender(
      <DismissHarness
        onClose={onClose}
        options={{ enabled: true, defer: false }}
      />,
    );

    fireEvent.mouseDown(getByTestId("inside"));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.mouseDown(getByTestId("outside"));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);

    rerender(
      <DismissHarness
        onClose={onClose}
        options={{ enabled: false, defer: false }}
      />,
    );

    fireEvent.mouseDown(getByTestId("outside"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("registers Escape synchronously even when defer is true so LIFO order holds", () => {
    vi.useFakeTimers();
    const closeLower = vi.fn();
    const closeUpper = vi.fn();

    const { rerender } = render(
      <>
        <DismissHarness onClose={closeLower} options={{ defer: true }} />
        <EscapeLayer onEscape={closeUpper} />
      </>,
    );

    // Flush deferred mousedown timer to ensure Escape was NOT pushed on top later.
    act(() => {
      vi.runAllTimers();
    });

    fireEvent.keyDown(window, { key: "Escape" });
    expect(closeUpper).toHaveBeenCalledTimes(1);
    expect(closeLower).not.toHaveBeenCalled();

    rerender(<DismissHarness onClose={closeLower} options={{ defer: true }} />);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(closeLower).toHaveBeenCalledTimes(1);
  });

  it("defers outside mousedown binding by default and binds immediately when defer is false", () => {
    vi.useFakeTimers();
    const onDeferredClose = vi.fn();
    const { getByTestId, unmount } = render(
      <DismissHarness onClose={onDeferredClose} />,
    );

    // Before setTimeout(0) fires, outside mousedown is ignored.
    fireEvent.mouseDown(getByTestId("outside"));
    expect(onDeferredClose).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(0);
    });

    fireEvent.mouseDown(getByTestId("outside"));
    expect(onDeferredClose).toHaveBeenCalledTimes(1);
    unmount();

    const onImmediateClose = vi.fn();
    const immediate = render(
      <DismissHarness onClose={onImmediateClose} options={{ defer: false }} />,
    );
    fireEvent.mouseDown(immediate.getByTestId("outside"));
    expect(onImmediateClose).toHaveBeenCalledTimes(1);
  });

  it("catches outside clicks when capture is true even if target stops propagation", () => {
    const onBubbleClose = vi.fn();
    const bubble = render(
      <DismissHarness
        onClose={onBubbleClose}
        options={{ defer: false, capture: false }}
        stopPropagationOnOutside
      />,
    );
    fireEvent.mouseDown(bubble.getByTestId("outside"));
    expect(onBubbleClose).not.toHaveBeenCalled();
    bubble.unmount();

    const onCaptureClose = vi.fn();
    const capture = render(
      <DismissHarness
        onClose={onCaptureClose}
        options={{ defer: false, capture: true }}
        stopPropagationOnOutside
      />,
    );
    fireEvent.mouseDown(capture.getByTestId("outside"));
    expect(onCaptureClose).toHaveBeenCalledTimes(1);
  });

  it("routes outside clicks to onOutsideClick while keeping Escape on onClose", () => {
    const onClose = vi.fn();
    const onOutsideClick = vi.fn();

    const { getByTestId } = render(
      <DismissHarness
        onClose={onClose}
        options={{ defer: false, onOutsideClick }}
      />,
    );

    fireEvent.mouseDown(getByTestId("inside"));
    expect(onOutsideClick).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.mouseDown(getByTestId("outside"));
    expect(onOutsideClick).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOutsideClick).toHaveBeenCalledTimes(1);
  });

  it("dismisses on focusout to an outside element when onFocusOut is enabled", () => {
    const onClose = vi.fn();
    const { getByTestId } = render(
      <DismissHarness
        onClose={onClose}
        options={{ defer: false, onFocusOut: true }}
      />,
    );

    // Null relatedTarget is ignored.
    fireEvent.focusOut(getByTestId("inside"), { relatedTarget: null });
    expect(onClose).not.toHaveBeenCalled();

    // Moving focus to an element outside the popover triggers onClose.
    fireEvent.focusOut(getByTestId("inside"), {
      relatedTarget: getByTestId("outside"),
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps pre-refactor fallback: outside clicks dismiss when ref.current is null", () => {
    const onClose = vi.fn();
    const { getByTestId } = render(
      <DismissHarness
        onClose={onClose}
        options={{ defer: false }}
        attachRef={false}
      />,
    );

    fireEvent.mouseDown(getByTestId("outside"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

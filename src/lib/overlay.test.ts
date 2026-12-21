// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasActiveOverlay,
  isOverlayOpen,
  OVERLAY_ATTR,
  OVERLAY_ID_ATTR,
  registerOverlayEscape,
  useAnyOverlayOpen,
} from "./overlay";

describe("overlay helper", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("detects active overlays via data-papr-overlay and named overlays via data-papr-overlay-id", () => {
    expect(hasActiveOverlay()).toBe(false);
    expect(isOverlayOpen("command-palette")).toBe(false);

    const el = document.createElement("div");
    el.setAttribute(OVERLAY_ATTR, "modal");
    el.setAttribute(OVERLAY_ID_ATTR, "command-palette");
    document.body.appendChild(el);

    expect(hasActiveOverlay()).toBe(true);
    expect(isOverlayOpen("command-palette")).toBe(true);
    expect(isOverlayOpen("settings")).toBe(false);
  });

  it("invokes Escape handlers in LIFO order and prevents default so bubble listeners stay idle", () => {
    const first = vi.fn();
    const second = vi.fn();
    const bubbleEscape = vi.fn();
    const onBubble = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        bubbleEscape();
      }
    };
    window.addEventListener("keydown", onBubble);

    const unregFirst = registerOverlayEscape(first);
    const unregSecond = registerOverlayEscape(second);

    const ev1 = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
      bubbles: true,
    });
    window.dispatchEvent(ev1);

    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    expect(ev1.defaultPrevented).toBe(true);
    expect(bubbleEscape).not.toHaveBeenCalled();

    unregSecond();

    const ev2 = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
      bubbles: true,
    });
    window.dispatchEvent(ev2);

    expect(first).toHaveBeenCalledTimes(1);
    expect(ev2.defaultPrevented).toBe(true);
    expect(bubbleEscape).not.toHaveBeenCalled();

    unregFirst();
    window.removeEventListener("keydown", onBubble);
  });

  it("skips Escape during IME composition (isComposing or keyCode 229)", () => {
    const onEscape = vi.fn();
    const unregister = registerOverlayEscape(onEscape);

    const composingEv = new KeyboardEvent("keydown", {
      key: "Escape",
      isComposing: true,
      cancelable: true,
    });
    window.dispatchEvent(composingEv);
    expect(onEscape).not.toHaveBeenCalled();
    expect(composingEv.defaultPrevented).toBe(false);

    const keyCode229Ev = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    });
    Object.defineProperty(keyCode229Ev, "keyCode", { value: 229 });
    window.dispatchEvent(keyCode229Ev);
    expect(onEscape).not.toHaveBeenCalled();

    unregister();
  });
});

describe("useAnyOverlayOpen", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("tracks mounted overlays and attribute mutations on document.body", async () => {
    const { result, unmount } = renderHook(() => useAnyOverlayOpen());
    expect(result.current).toBe(false);

    // Adding a [data-papr-overlay] node flips state to true.
    const modal = document.createElement("div");
    modal.setAttribute(OVERLAY_ATTR, "modal");
    act(() => {
      document.body.appendChild(modal);
    });
    await waitFor(() => {
      expect(result.current).toBe(true);
    });

    // Removing the node flips state back to false.
    act(() => {
      modal.remove();
    });
    await waitFor(() => {
      expect(result.current).toBe(false);
    });

    // Adding and removing the attribute on an already-mounted element updates state.
    const existing = document.createElement("div");
    document.body.appendChild(existing);
    act(() => {
      existing.setAttribute(OVERLAY_ATTR, "popover");
    });
    await waitFor(() => {
      expect(result.current).toBe(true);
    });

    act(() => {
      existing.removeAttribute(OVERLAY_ATTR);
    });
    await waitFor(() => {
      expect(result.current).toBe(false);
    });

    unmount();
  });

  it("starts true when an overlay is already mounted before the hook mounts", () => {
    const existing = document.createElement("div");
    existing.setAttribute(OVERLAY_ATTR, "popover");
    document.body.appendChild(existing);

    const { result, unmount } = renderHook(() => useAnyOverlayOpen());
    expect(result.current).toBe(true);
    unmount();
  });

  it("deduplicates updates so unrelated DOM mutations and stacked overlays do not re-render", async () => {
    let renders = 0;
    const { result, unmount } = renderHook(() => {
      renders += 1;
      return useAnyOverlayOpen();
    });
    expect(result.current).toBe(false);
    const baselineRenders = renders;

    // Unrelated DOM mutations should not trigger any re-render.
    const plain = document.createElement("div");
    await act(async () => {
      document.body.appendChild(plain);
      plain.setAttribute("data-unrelated", "1");
      plain.textContent = "hello";
      await Promise.resolve();
    });
    expect(result.current).toBe(false);
    expect(renders).toBe(baselineRenders);

    // Mounting the first overlay triggers a single transition to true.
    const first = document.createElement("div");
    first.setAttribute(OVERLAY_ATTR, "popover");
    act(() => {
      document.body.appendChild(first);
    });
    await waitFor(() => {
      expect(result.current).toBe(true);
    });
    const afterFirstOverlayRenders = renders;

    // Stacking a second overlay and removing it while the first stays open must not re-render.
    const second = document.createElement("div");
    second.setAttribute(OVERLAY_ATTR, "modal");
    await act(async () => {
      document.body.appendChild(second);
      await Promise.resolve();
      second.remove();
      await Promise.resolve();
    });
    expect(result.current).toBe(true);
    expect(renders).toBe(afterFirstOverlayRenders);

    // Removing the last overlay transitions back to false.
    act(() => {
      first.remove();
    });
    await waitFor(() => {
      expect(result.current).toBe(false);
    });

    unmount();
  });
});

// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasActiveOverlay,
  isOverlayOpen,
  OVERLAY_ATTR,
  OVERLAY_ID_ATTR,
  registerOverlayEscape,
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

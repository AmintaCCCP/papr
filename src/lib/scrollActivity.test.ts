// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initScrollActivity } from "./scrollActivity";

describe("initScrollActivity", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = "";
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("adds .is-scrolling on capture-phase scroll and removes it after idleMs", () => {
    const cleanup = initScrollActivity(document, 800);
    const pane = document.createElement("div");
    document.body.appendChild(pane);

    pane.dispatchEvent(new Event("scroll"));
    expect(pane.classList.contains("is-scrolling")).toBe(true);

    vi.advanceTimersByTime(799);
    expect(pane.classList.contains("is-scrolling")).toBe(true);

    vi.advanceTimersByTime(1);
    expect(pane.classList.contains("is-scrolling")).toBe(false);

    cleanup();
  });

  it("resets the idle timer on subsequent scroll events", () => {
    const cleanup = initScrollActivity(document, 800);
    const pane = document.createElement("div");
    document.body.appendChild(pane);

    pane.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(500);
    pane.dispatchEvent(new Event("scroll"));

    vi.advanceTimersByTime(500);
    expect(pane.classList.contains("is-scrolling")).toBe(true);

    vi.advanceTimersByTime(300);
    expect(pane.classList.contains("is-scrolling")).toBe(false);

    cleanup();
  });

  it("tracks multiple scrollable containers independently", () => {
    const cleanup = initScrollActivity(document, 800);
    const sidebar = document.createElement("div");
    const reader = document.createElement("div");
    document.body.append(sidebar, reader);

    sidebar.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(400);
    reader.dispatchEvent(new Event("scroll"));

    vi.advanceTimersByTime(400);
    expect(sidebar.classList.contains("is-scrolling")).toBe(false);
    expect(reader.classList.contains("is-scrolling")).toBe(true);

    vi.advanceTimersByTime(400);
    expect(reader.classList.contains("is-scrolling")).toBe(false);

    cleanup();
  });

  it("stops listening after cleanup is called", () => {
    const cleanup = initScrollActivity(document, 800);
    const pane = document.createElement("div");
    document.body.appendChild(pane);

    cleanup();
    pane.dispatchEvent(new Event("scroll"));
    expect(pane.classList.contains("is-scrolling")).toBe(false);
  });

  it("clears pending idle timers on cleanup", () => {
    const cleanup = initScrollActivity(document, 800);
    const pane = document.createElement("div");
    document.body.appendChild(pane);

    pane.dispatchEvent(new Event("scroll"));
    expect(pane.classList.contains("is-scrolling")).toBe(true);

    // Re-initialise and scroll again before the first instance's idle timer
    // would have fired. The stale timer must not strip the fresh class.
    vi.advanceTimersByTime(400);
    cleanup();
    const cleanupAgain = initScrollActivity(document, 800);
    pane.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(400);
    expect(pane.classList.contains("is-scrolling")).toBe(true);

    vi.advanceTimersByTime(400);
    expect(pane.classList.contains("is-scrolling")).toBe(false);
    cleanupAgain();
  });
});

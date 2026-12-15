// @tanstack/virtual-core debounces its scroll-idle notify with a
// `window.setTimeout(isScrollingResetDelay)` on every scroll event
// (`observeElementOffset`, default delay 150 ms), and the cleanup the
// `useVirtualizer` hook runs on unmount only drops listeners, the observer and
// a rAF handle — it never clears that timer (virtual-core 3.14).
//
// A test file whose last scroll happens less than one delay before it ends
// therefore leaves the callback pending past the end of the file: vitest tears
// the jsdom environment down, then the callback notifies, React dispatches, and
// react-dom's `resolveUpdatePriority` reads a bare `window` → unhandled
// `ReferenceError: window is not defined`. Every test still passes, but the run
// exits non-zero — the flake that reddened main after 4028913, where the same
// head was green on the PR branch because worker teardown happened to outlive
// the timer there.
//
// Drain past the delay while jsdom is still alive, so the late notify lands on
// the already-unmounted tree (a no-op) instead of on a dead environment. Our
// timer is scheduled after the pending one, so the debounce always fires first.
// Call it from `afterEach` after the component has been unmounted.
const SCROLL_IDLE_DRAIN_MS = 250; // isScrollingResetDelay (150 ms) + margin

export const flushVirtualizerTimers = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, SCROLL_IDLE_DRAIN_MS));

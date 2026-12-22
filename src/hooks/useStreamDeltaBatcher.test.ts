// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockAnimationFrames } from "../test/rafMock";
import { useStreamDeltaBatcher } from "./useStreamDeltaBatcher";

describe("useStreamDeltaBatcher", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("coalesces multiple deltas into a single flush per animation frame", () => {
    const raf = mockAnimationFrames();
    try {
      const { result } = renderHook(() => useStreamDeltaBatcher());
      const onFlush = vi.fn();
      const run = result.current.begin(onFlush);

      run.push("hello ");
      run.push("world");
      run.push("");
      expect(raf.pendingCount).toBe(1);
      expect(onFlush).not.toHaveBeenCalled();

      raf.flush();
      expect(onFlush).toHaveBeenCalledTimes(1);
      expect(onFlush).toHaveBeenCalledWith("hello world");
      expect(raf.pendingCount).toBe(0);
    } finally {
      raf.restore();
    }
  });

  it("flushes buffered deltas synchronously and cancels the pending frame", () => {
    const raf = mockAnimationFrames();
    try {
      const { result } = renderHook(() => useStreamDeltaBatcher());
      const onFlush = vi.fn();
      const run = result.current.begin(onFlush);

      run.push("part 1 ");
      run.push("part 2");
      expect(raf.pendingCount).toBe(1);

      run.flush();
      expect(raf.pendingCount).toBe(0);
      expect(raf.cafSpy).toHaveBeenCalledTimes(1);
      expect(onFlush).toHaveBeenCalledTimes(1);
      expect(onFlush).toHaveBeenCalledWith("part 1 part 2");
    } finally {
      raf.restore();
    }
  });

  it("ignores stale frame callbacks and late pushes after a new run begins", () => {
    const raf = mockAnimationFrames();
    try {
      const { result } = renderHook(() => useStreamDeltaBatcher());
      const onFlushA = vi.fn();
      const onFlushB = vi.fn();

      const runA = result.current.begin(onFlushA);
      runA.push("stale");
      const staleCb = Array.from(raf.callbacks.values())[0];

      const runB = result.current.begin(onFlushB);
      expect(runA.isActive()).toBe(false);
      expect(runB.isActive()).toBe(true);
      expect(raf.pendingCount).toBe(0);

      runB.push("fresh");
      expect(raf.pendingCount).toBe(1);
      const freshCb = Array.from(raf.callbacks.values())[0];

      // Late stale callback and late push must not disturb run B.
      staleCb(performance.now());
      runA.push(" more stale");
      runA.flush();
      runB.push(" text");
      expect(raf.pendingCount).toBe(1);

      freshCb(performance.now());
      expect(onFlushA).not.toHaveBeenCalled();
      expect(onFlushB).toHaveBeenCalledTimes(1);
      expect(onFlushB).toHaveBeenCalledWith("fresh text");
    } finally {
      raf.restore();
    }
  });

  it("cancels pending frames and invalidates the active run on unmount", () => {
    const raf = mockAnimationFrames();
    try {
      const { result, unmount } = renderHook(() => useStreamDeltaBatcher());
      const onFlush = vi.fn();
      const run = result.current.begin(onFlush);

      run.push("before unmount");
      expect(raf.pendingCount).toBe(1);
      const staleCb = Array.from(raf.callbacks.values())[0];

      unmount();
      expect(raf.pendingCount).toBe(0);
      expect(raf.cafSpy).toHaveBeenCalledTimes(1);
      expect(run.isActive()).toBe(false);

      staleCb(performance.now());
      run.push("after unmount");
      run.flush();
      expect(onFlush).not.toHaveBeenCalled();
    } finally {
      raf.restore();
    }
  });
});

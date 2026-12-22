import { vi } from "vitest";

/**
 * Stub `window.requestAnimationFrame` and `window.cancelAnimationFrame` with an
 * in-memory frame queue for deterministic unit and component tests.
 */
export function mockAnimationFrames() {
  const callbacks = new Map<number, FrameRequestCallback>();
  let nextFrameId = 1;

  const rafSpy = vi
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation((cb) => {
      const id = nextFrameId++;
      callbacks.set(id, cb);
      return id;
    });

  const cafSpy = vi
    .spyOn(window, "cancelAnimationFrame")
    .mockImplementation((id) => {
      callbacks.delete(id);
    });

  return {
    /** Pending animation frame callbacks keyed by frame id. */
    callbacks,
    rafSpy,
    cafSpy,
    /** Number of currently queued (unflushed, uncanceled) animation frames. */
    get pendingCount() {
      return callbacks.size;
    },
    /** Drain and invoke all currently queued callbacks synchronously. */
    flush(timestamp = performance.now()) {
      const pending = Array.from(callbacks.entries());
      callbacks.clear();
      for (const [, cb] of pending) cb(timestamp);
    },
    /** Restore both `requestAnimationFrame` and `cancelAnimationFrame` spies. */
    restore() {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    },
  };
}

export type RafMock = ReturnType<typeof mockAnimationFrames>;

import { useCallback, useEffect, useMemo, useRef } from "react";

export interface StreamDeltaRun {
  /** Queue a text delta to be flushed on the next animation frame. */
  push: (delta: string) => void;
  /** Synchronously flush any buffered deltas and cancel any pending frame. */
  flush: () => void;
  /** Returns true while this run has not been superseded, canceled, or unmounted. */
  isActive: () => boolean;
}

export interface StreamDeltaBatcher {
  /**
   * Begin a new streaming run, canceling any pending frame and discarding any
   * buffered deltas from previous runs. Returns a run-scoped handle whose
   * `push` and `flush` become no-ops once superseded or canceled.
   */
  begin: (onFlush: (chunk: string) => void) => StreamDeltaRun;
  /**
   * Cancel any pending animation frame, discard buffered deltas, and invalidate
   * the current run so late callbacks or events become safe no-ops.
   */
  cancel: () => void;
}

/**
 * Coalesce high-frequency AI streaming text deltas to at most one state update
 * per animation frame, with stale-run guards and automatic unmount cleanup.
 */
export function useStreamDeltaBatcher(): StreamDeltaBatcher {
  const tokenRef = useRef(0);
  const pendingRef = useRef("");
  const rafIdRef = useRef<number | null>(null);

  const cancel = useCallback(() => {
    tokenRef.current += 1;
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    pendingRef.current = "";
  }, []);

  useEffect(() => {
    return () => {
      cancel();
    };
  }, [cancel]);

  const begin = useCallback(
    (onFlush: (chunk: string) => void): StreamDeltaRun => {
      cancel();
      const token = tokenRef.current;

      const isActive = () => tokenRef.current === token;

      const flush = () => {
        // A stale run must not touch the shared frame id or buffer: they belong
        // to the current run now. `cancel()` already cleared this run.
        if (tokenRef.current !== token) return;
        if (rafIdRef.current !== null) {
          window.cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = null;
        }
        const chunk = pendingRef.current;
        if (!chunk) return;
        pendingRef.current = "";
        onFlush(chunk);
      };

      const push = (delta: string) => {
        if (tokenRef.current !== token || !delta) return;
        pendingRef.current += delta;
        if (rafIdRef.current !== null) return;
        rafIdRef.current = window.requestAnimationFrame(() => {
          if (tokenRef.current !== token) return;
          rafIdRef.current = null;
          const chunk = pendingRef.current;
          if (!chunk) return;
          pendingRef.current = "";
          onFlush(chunk);
        });
      };

      return { push, flush, isActive };
    },
    [cancel],
  );

  return useMemo(() => ({ begin, cancel }), [begin, cancel]);
}

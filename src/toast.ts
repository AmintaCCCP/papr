// Global toast notifications.
//
// A priority-tiered stack of transient pills at the bottom of the window,
// driven by a tiny store so any module — React component or not — can raise
// one without threading a callback through props.
//
// Three priority tiers:
//   • undo — destructive recovery banners (`withUndo`), timer-coupled to
//            visibility and hover/focus so deletes never commit while hidden
//   • high — error alerts (`toast.error`, `reportError`) and long-lived
//            action prompts
//   • info — routine confirmations (`toast.show`), coalesced into 1 slot so
//            they never evict `undo` or `high` toasts

import { create } from "zustand";
import i18n from "./i18n";
import { errorText } from "./lib/errors";

export type ToastTone = "default" | "error";
export type ToastPriority = "undo" | "high" | "info";
export type ToastDismissReason = "timeout" | "close" | "action" | "replace";
export type ToastPauseSource = "hover" | "focus";

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface ToastItem {
  id: number;
  text: string;
  kbd?: string;
  tone: ToastTone;
  priority: ToastPriority;
  action?: ToastAction;
  secondaryAction?: ToastAction;
  /** ms on screen before auto-dismiss. */
  duration: number;
  /** Lifecycle hook called once when the toast is dismissed. */
  onDismiss?: (reason: ToastDismissReason) => void;
}

export type ToastPushInput = Omit<ToastItem, "id" | "priority"> & {
  priority?: ToastPriority;
};

interface ToastState {
  /** Visible toast stack (capped at 4: up to 3 protected + 1 info). */
  toasts: ToastItem[];
  /** FIFO overflow queue for protected (`undo` / `high`) toasts. */
  queue: ToastItem[];
  /** Most recently pushed visible toast (derived convenience for legacy callers). */
  current: ToastItem | null;
  push: (t: ToastPushInput) => number;
  dismiss: (id?: number, reason?: ToastDismissReason) => void;
  pause: (id: number, source?: ToastPauseSource) => void;
  resume: (id: number, source?: ToastPauseSource) => void;
  clear: () => void;
}

// Up to 3 protected (`undo` or `high`) toasts plus 1 coalesced `info` toast.
const MAX_PROTECTED_VISIBLE = 3;

// A monotonic counter, not Date.now(): two toasts raised in the same
// millisecond would otherwise collide on the React render key.
let seq = 0;

interface ToastTimerEntry {
  timerId: ReturnType<typeof setTimeout> | null;
  startedAt: number;
  remainingMs: number;
  pauseSources: Set<ToastPauseSource>;
}

const timers = new Map<number, ToastTimerEntry>();

function isProtected(priority: ToastPriority): boolean {
  return priority === "undo" || priority === "high";
}

function inferPriority(t: ToastPushInput): ToastPriority {
  if (t.priority) return t.priority;
  if (t.tone === "error" || t.action || t.secondaryAction) return "high";
  return "info";
}

function deriveCurrent(toasts: ToastItem[]): ToastItem | null {
  if (toasts.length === 0) return null;
  let latest = toasts[0];
  for (let i = 1; i < toasts.length; i++) {
    if (toasts[i].id > latest.id) latest = toasts[i];
  }
  return latest;
}

function clearTimer(id: number): void {
  const entry = timers.get(id);
  if (!entry) return;
  if (entry.timerId !== null) {
    globalThis.clearTimeout(entry.timerId);
  }
  timers.delete(id);
}

function startTimer(item: ToastItem): void {
  clearTimer(item.id);
  if (!Number.isFinite(item.duration)) return;
  const remainingMs = Math.max(0, item.duration);
  const entry: ToastTimerEntry = {
    timerId: null,
    startedAt: Date.now(),
    remainingMs,
    pauseSources: new Set(),
  };
  entry.timerId = globalThis.setTimeout(() => {
    useToasts.getState().dismiss(item.id, "timeout");
  }, remainingMs);
  timers.set(item.id, entry);
}

export const useToasts = create<ToastState>((set, get) => ({
  toasts: [],
  queue: [],
  current: null,
  push: (input) => {
    const id = ++seq;
    const item: ToastItem = {
      ...input,
      id,
      priority: inferPriority(input),
    };

    if (item.priority === "info") {
      const prev = get().toasts;
      const replaced = prev.find((t) => t.priority === "info");
      if (replaced) clearTimer(replaced.id);
      const nextToasts = [...prev.filter((t) => t.priority !== "info"), item];
      set({ toasts: nextToasts, current: deriveCurrent(nextToasts) });
      startTimer(item);
      replaced?.onDismiss?.("replace");
      return id;
    }

    const { toasts, queue } = get();
    const visibleProtectedCount = toasts.filter((t) =>
      isProtected(t.priority),
    ).length;

    if (visibleProtectedCount < MAX_PROTECTED_VISIBLE) {
      const nextToasts = [...toasts, item];
      set({ toasts: nextToasts, current: deriveCurrent(nextToasts) });
      startTimer(item);
    } else {
      set({ queue: [...queue, item] });
    }
    return id;
  },
  // `dismiss()` clears `current`; `dismiss(id, reason)` removes that toast
  // from either the visible stack or overflow queue, promotes the next queued
  // protected toast if a slot freed up, and fires its lifecycle callback.
  dismiss: (id, reason = "close") => {
    const state = get();
    const targetId = id ?? state.current?.id;
    if (targetId === undefined) return;

    const visibleIdx = state.toasts.findIndex((t) => t.id === targetId);
    if (visibleIdx !== -1) {
      const removed = state.toasts[visibleIdx];
      clearTimer(removed.id);

      let nextToasts = state.toasts.filter((t) => t.id !== targetId);
      let nextQueue = state.queue;
      let promoted: ToastItem | undefined;

      if (isProtected(removed.priority) && nextQueue.length > 0) {
        [promoted, ...nextQueue] = nextQueue;
        nextToasts = [...nextToasts, promoted];
      }

      set({
        toasts: nextToasts,
        queue: nextQueue,
        current: deriveCurrent(nextToasts),
      });

      if (promoted) startTimer(promoted);
      removed.onDismiss?.(reason);
      return;
    }

    const queuedIdx = state.queue.findIndex((t) => t.id === targetId);
    if (queuedIdx !== -1) {
      const removed = state.queue[queuedIdx];
      const nextQueue = state.queue.filter((t) => t.id !== targetId);
      set({ queue: nextQueue });
      removed.onDismiss?.(reason);
    }
  },
  pause: (id, source = "hover") => {
    const entry = timers.get(id);
    if (!entry) return;
    const wasPaused = entry.pauseSources.size > 0;
    entry.pauseSources.add(source);
    if (wasPaused) return;

    if (entry.timerId !== null) {
      globalThis.clearTimeout(entry.timerId);
      entry.timerId = null;
    }
    const elapsed = Math.max(0, Date.now() - entry.startedAt);
    entry.remainingMs = Math.max(0, entry.remainingMs - elapsed);
  },
  resume: (id, source = "hover") => {
    const entry = timers.get(id);
    if (!entry) return;
    if (!entry.pauseSources.delete(source)) return;
    if (entry.pauseSources.size > 0) return;

    entry.startedAt = Date.now();
    entry.timerId = globalThis.setTimeout(() => {
      useToasts.getState().dismiss(id, "timeout");
    }, entry.remainingMs);
  },
  clear: () => {
    for (const id of Array.from(timers.keys())) {
      clearTimer(id);
    }
    set({ toasts: [], queue: [], current: null });
  },
}));

// A confirmation reads at a glance; an error must survive a glance away; an
// undo window must be long enough to actually catch a misclick.
export const SUCCESS_MS = 1900;
export const ERROR_MS = 7000;
export const UNDO_MS = 6000;

export const toast = {
  show: (text: string, kbd?: string) =>
    useToasts.getState().push({
      text,
      kbd,
      tone: "default",
      priority: "info",
      duration: SUCCESS_MS,
    }),
  error: (text: string) =>
    useToasts.getState().push({
      text,
      tone: "error",
      priority: "high",
      duration: ERROR_MS,
    }),
};

/** Raise an error toast from any caught exception. */
export function reportError(e: unknown): void {
  toast.error(errorText(e));
}

/**
 * Run a destructive action behind a grace period, with an Undo toast.
 *
 * `apply` runs now so the UI reacts immediately (the row vanishes). `commit`
 * — the irreversible backend call — is coupled to the Undo toast's visible
 * lifecycle: it runs once when the visible countdown expires naturally or when
 * the user explicitly closes the toast, pauses while hovered or focused, and
 * never commits while waiting in the overflow queue. `revert` runs instead if
 * the user clicks Undo.
 */
export function withUndo(opts: {
  text: string;
  apply: () => void;
  commit: () => void;
  revert: () => void;
}): void {
  opts.apply();
  let settled = false;
  const commitOnce = () => {
    if (settled) return;
    settled = true;
    opts.commit();
  };
  const revertOnce = () => {
    if (settled) return;
    settled = true;
    opts.revert();
  };
  useToasts.getState().push({
    text: opts.text,
    tone: "default",
    priority: "undo",
    duration: UNDO_MS,
    action: {
      label: i18n.t("common.undo"),
      run: revertOnce,
    },
    onDismiss: (reason) => {
      if (reason !== "action") commitOnce();
    },
  });
}

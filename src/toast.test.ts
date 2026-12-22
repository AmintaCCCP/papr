// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "./i18n";
import {
  ERROR_MS,
  SUCCESS_MS,
  toast,
  UNDO_MS,
  useToasts,
  withUndo,
} from "./toast";

describe("priority-tiered toast store", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    await i18n.changeLanguage("en");
    useToasts.getState().clear();
  });

  afterEach(() => {
    useToasts.getState().clear();
    vi.useRealTimers();
  });

  it("coalesces routine info toasts without evicting active undo or error toasts", () => {
    const commit = vi.fn();
    const revert = vi.fn();
    withUndo({
      text: "Feed deleted",
      apply: vi.fn(),
      commit,
      revert,
    });
    toast.error("Network error");
    toast.show("Copied link");
    toast.show("Marked 3 read");

    const { toasts } = useToasts.getState();
    expect(toasts.map((t) => t.text)).toEqual([
      "Feed deleted",
      "Network error",
      "Marked 3 read",
    ]);
    expect(toasts.filter((t) => t.priority === "info")).toHaveLength(1);
    expect(toasts.find((t) => t.text === "Feed deleted")?.action?.label).toBe(
      i18n.t("common.undo"),
    );

    // Routine info expires after SUCCESS_MS while undo and error remain visible.
    vi.advanceTimersByTime(SUCCESS_MS);
    expect(useToasts.getState().toasts.map((t) => t.text)).toEqual([
      "Feed deleted",
      "Network error",
    ]);
    expect(commit).not.toHaveBeenCalled();
  });

  it("keeps a 7-second error alert visible for its full duration when routine info fires", () => {
    toast.error("AI request failed");

    vi.advanceTimersByTime(1000);
    toast.show("Starred");
    expect(useToasts.getState().toasts.map((t) => t.text)).toEqual([
      "AI request failed",
      "Starred",
    ]);

    // Routine info clears after 1900ms; error still has 4100ms left.
    vi.advanceTimersByTime(SUCCESS_MS);
    expect(useToasts.getState().toasts.map((t) => t.text)).toEqual([
      "AI request failed",
    ]);

    vi.advanceTimersByTime(ERROR_MS - 1000 - SUCCESS_MS - 1);
    expect(useToasts.getState().toasts.map((t) => t.text)).toEqual([
      "AI request failed",
    ]);

    vi.advanceTimersByTime(1);
    expect(useToasts.getState().toasts).toEqual([]);
  });

  it("supports two concurrent withUndo actions with independent timers and undo", () => {
    const applyA = vi.fn();
    const commitA = vi.fn();
    const revertA = vi.fn();
    const applyB = vi.fn();
    const commitB = vi.fn();
    const revertB = vi.fn();

    withUndo({
      text: "Deleted tag A",
      apply: applyA,
      commit: commitA,
      revert: revertA,
    });
    vi.advanceTimersByTime(2000);
    withUndo({
      text: "Deleted tag B",
      apply: applyB,
      commit: commitB,
      revert: revertB,
    });

    expect(applyA).toHaveBeenCalledTimes(1);
    expect(applyB).toHaveBeenCalledTimes(1);
    expect(useToasts.getState().toasts.map((t) => t.text)).toEqual([
      "Deleted tag A",
      "Deleted tag B",
    ]);

    // Undo the first deletion while the second remains active.
    const toastA = useToasts
      .getState()
      .toasts.find((t) => t.text === "Deleted tag A");
    expect(toastA).toBeDefined();
    toastA?.action?.run();
    useToasts.getState().dismiss(toastA!.id, "action");

    expect(revertA).toHaveBeenCalledTimes(1);
    expect(commitA).not.toHaveBeenCalled();
    expect(useToasts.getState().toasts.map((t) => t.text)).toEqual([
      "Deleted tag B",
    ]);

    // After 4000ms more (6000ms since A, 4000ms since B), B is still active.
    vi.advanceTimersByTime(4000);
    expect(commitA).not.toHaveBeenCalled();
    expect(commitB).not.toHaveBeenCalled();
    expect(useToasts.getState().toasts.map((t) => t.text)).toEqual([
      "Deleted tag B",
    ]);

    // After 2000ms more (6000ms since B), B commits once.
    vi.advanceTimersByTime(2000);
    expect(commitB).toHaveBeenCalledTimes(1);
    expect(revertB).not.toHaveBeenCalled();
    expect(useToasts.getState().toasts).toEqual([]);
  });

  it("pauses both auto-dismiss and commit while hovered or focused and resumes cleanly", () => {
    const commit = vi.fn();
    const revert = vi.fn();
    withUndo({ text: "Deleted feed", apply: vi.fn(), commit, revert });

    const id = useToasts.getState().toasts[0].id;

    // Advance 3s, then hover to pause.
    vi.advanceTimersByTime(3000);
    useToasts.getState().pause(id, "hover");

    // Waiting 20s while hovered must not dismiss or commit.
    vi.advanceTimersByTime(20_000);
    expect(commit).not.toHaveBeenCalled();
    expect(useToasts.getState().toasts).toHaveLength(1);

    // Focus while still hovered, then unhover -> must stay paused because focus is active.
    useToasts.getState().pause(id, "focus");
    useToasts.getState().resume(id, "hover");
    vi.advanceTimersByTime(10_000);
    expect(commit).not.toHaveBeenCalled();
    expect(useToasts.getState().toasts).toHaveLength(1);

    // Blur -> resumes with ~3000ms remaining.
    useToasts.getState().resume(id, "focus");
    vi.advanceTimersByTime(2999);
    expect(commit).not.toHaveBeenCalled();
    expect(useToasts.getState().toasts).toHaveLength(1);

    vi.advanceTimersByTime(1);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(useToasts.getState().toasts).toEqual([]);
  });

  it("commits deterministically once when closing an Undo toast and leaves no orphan timer", () => {
    const commit = vi.fn();
    const revert = vi.fn();
    withUndo({ text: "Deleted highlight", apply: vi.fn(), commit, revert });

    const id = useToasts.getState().toasts[0].id;
    vi.advanceTimersByTime(1500);
    useToasts.getState().dismiss(id, "close");

    expect(commit).toHaveBeenCalledTimes(1);
    expect(revert).not.toHaveBeenCalled();
    expect(useToasts.getState().toasts).toEqual([]);

    // Advancing past the original 6s window must not commit a second time.
    vi.advanceTimersByTime(UNDO_MS * 2);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("caps visible toasts at 4 (3 protected + 1 info) and queues overflow protected items in FIFO order", () => {
    const commits = [vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn()];
    const reverts = [vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn()];

    for (let i = 0; i < 5; i++) {
      withUndo({
        text: `Undo ${i + 1}`,
        apply: vi.fn(),
        commit: commits[i],
        revert: reverts[i],
      });
    }
    toast.show("Saved");

    // 3 protected + 1 info visible; 2 protected queued in FIFO order.
    expect(useToasts.getState().toasts).toHaveLength(4);
    expect(useToasts.getState().toasts.map((t) => t.text)).toEqual([
      "Undo 1",
      "Undo 2",
      "Undo 3",
      "Saved",
    ]);
    expect(useToasts.getState().queue.map((t) => t.text)).toEqual([
      "Undo 4",
      "Undo 5",
    ]);

    // Pause all 3 visible undo toasts and advance 15 seconds: queued Undo 4 & 5
    // must NEVER commit while hidden in the queue.
    for (const item of useToasts
      .getState()
      .toasts.filter((t) => t.priority === "undo")) {
      useToasts.getState().pause(item.id, "hover");
    }
    vi.advanceTimersByTime(15_000);
    expect(commits[3]).not.toHaveBeenCalled();
    expect(commits[4]).not.toHaveBeenCalled();

    // Dismiss Undo 1 -> Undo 4 is promoted from FIFO queue and starts its full 6s timer.
    const undo1 = useToasts.getState().toasts.find((t) => t.text === "Undo 1");
    expect(undo1).toBeDefined();
    useToasts.getState().dismiss(undo1!.id, "close");
    expect(commits[0]).toHaveBeenCalledTimes(1);
    expect(useToasts.getState().toasts.map((t) => t.text)).toEqual([
      "Undo 2",
      "Undo 3",
      "Undo 4",
    ]);
    expect(useToasts.getState().queue.map((t) => t.text)).toEqual(["Undo 5"]);

    // Undo 4 gets its full 6-second window after becoming visible.
    vi.advanceTimersByTime(UNDO_MS - 1);
    expect(commits[3]).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(commits[3]).toHaveBeenCalledTimes(1);
    // Promoting Undo 5 when Undo 4 expires.
    expect(useToasts.getState().toasts.map((t) => t.text)).toEqual([
      "Undo 2",
      "Undo 3",
      "Undo 5",
    ]);
    expect(useToasts.getState().queue).toEqual([]);
  });

  it("infers high priority for direct error and action pushes while keeping routine pushes as info", () => {
    useToasts.getState().push({
      text: "Update available",
      tone: "default",
      duration: 60_000,
      action: { label: "Install", run: vi.fn() },
    });
    useToasts.getState().push({
      text: "Direct error",
      tone: "error",
      duration: 7000,
    });
    useToasts.getState().push({
      text: "Routine notice",
      tone: "default",
      duration: 4000,
    });

    const byText = new Map(
      useToasts.getState().toasts.map((t) => [t.text, t.priority]),
    );
    expect(byText.get("Update available")).toBe("high");
    expect(byText.get("Direct error")).toBe("high");
    expect(byText.get("Routine notice")).toBe("info");
  });
});

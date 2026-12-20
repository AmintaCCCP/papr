// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastHost } from "./App";
import i18n from "./i18n";
import { toast, UNDO_MS, useToasts, withUndo } from "./toast";

describe("ToastHost", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    await i18n.changeLanguage("en");
    useToasts.getState().clear();
  });

  afterEach(() => {
    cleanup();
    useToasts.getState().clear();
    vi.useRealTimers();
  });

  it("announces error toasts in role='alert' and info/undo toasts in role='status'", () => {
    const { getByRole } = render(<ToastHost />);

    act(() => {
      withUndo({
        text: "Feed removed",
        apply: vi.fn(),
        commit: vi.fn(),
        revert: vi.fn(),
      });
      toast.show("Link copied");
      toast.error("Sync failed");
    });

    const statusRegion = getByRole("status");
    const alertRegion = getByRole("alert");

    expect(statusRegion.getAttribute("aria-live")).toBe("polite");
    expect(alertRegion.getAttribute("aria-live")).toBe("assertive");

    expect(within(statusRegion).getByText("Feed removed")).toBeTruthy();
    expect(within(statusRegion).getByText("Link copied")).toBeTruthy();
    expect(within(statusRegion).queryByText("Sync failed")).toBeNull();

    expect(within(alertRegion).getByText("Sync failed")).toBeTruthy();
    expect(within(alertRegion).queryByText("Feed removed")).toBeNull();
  });

  it("pauses Undo countdown on pointer hover and keyboard focus until leave/blur", () => {
    const commit = vi.fn();
    const revert = vi.fn();
    const { getByText, queryByText } = render(<ToastHost />);

    act(() => {
      withUndo({
        text: "Topic deleted",
        apply: vi.fn(),
        commit,
        revert,
      });
    });

    const pill = getByText("Topic deleted").closest(".toast");
    expect(pill).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(3000);
    });

    // Hover pauses the countdown.
    fireEvent.mouseEnter(pill as Element);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(commit).not.toHaveBeenCalled();
    expect(queryByText("Topic deleted")).toBeTruthy();

    // Focus the Undo button, leave with pointer -> still paused by focus.
    const undoBtn = getByText(i18n.t("common.undo"));
    const closeBtn = (pill as Element).querySelector(
      ".toast-dismiss",
    ) as HTMLButtonElement;
    fireEvent.focus(undoBtn);
    fireEvent.mouseLeave(pill as Element);

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(commit).not.toHaveBeenCalled();

    // Moving focus from Undo button to Close button inside the same pill keeps it paused.
    fireEvent.blur(undoBtn, { relatedTarget: closeBtn });
    fireEvent.focus(closeBtn);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(commit).not.toHaveBeenCalled();

    // Blurring outside the pill resumes with remaining 3000ms.
    fireEvent.blur(closeBtn, { relatedTarget: document.body });
    act(() => {
      vi.advanceTimersByTime(2999);
    });
    expect(commit).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(queryByText("Topic deleted")).toBeNull();
  });

  it("reverts on Undo click and commits once on Close click", () => {
    const commit1 = vi.fn();
    const revert1 = vi.fn();
    const commit2 = vi.fn();
    const revert2 = vi.fn();

    const { getByText, queryByText } = render(<ToastHost />);

    act(() => {
      withUndo({
        text: "First delete",
        apply: vi.fn(),
        commit: commit1,
        revert: revert1,
      });
      withUndo({
        text: "Second delete",
        apply: vi.fn(),
        commit: commit2,
        revert: revert2,
      });
    });

    const pill1 = getByText("First delete").closest(".toast") as HTMLElement;
    const pill2 = getByText("Second delete").closest(".toast") as HTMLElement;

    // Click Undo on the first pill.
    fireEvent.click(within(pill1).getByText(i18n.t("common.undo")));
    expect(revert1).toHaveBeenCalledTimes(1);
    expect(commit1).not.toHaveBeenCalled();
    expect(queryByText("First delete")).toBeNull();
    expect(queryByText("Second delete")).toBeTruthy();

    // Click Close on the second pill -> commits deterministically once.
    fireEvent.click(within(pill2).getByLabelText(i18n.t("common.close")));
    expect(commit2).toHaveBeenCalledTimes(1);
    expect(revert2).not.toHaveBeenCalled();
    expect(queryByText("Second delete")).toBeNull();

    // Advancing timers does not trigger any stale commit.
    act(() => {
      vi.advanceTimersByTime(UNDO_MS * 2);
    });
    expect(commit1).not.toHaveBeenCalled();
    expect(commit2).toHaveBeenCalledTimes(1);
  });

  it("renders optional secondaryAction alongside action and dismisses on click", () => {
    const onUndo = vi.fn();
    const onManage = vi.fn();
    const { getByRole, queryByText } = render(<ToastHost />);

    act(() => {
      useToasts.getState().push({
        text: "Muted “AI hype” · 4 unread hidden",
        tone: "default",
        priority: "undo",
        duration: UNDO_MS,
        action: { label: "Undo", run: onUndo },
        secondaryAction: { label: "Manage filters", run: onManage },
      });
    });

    const undoBtn = getByRole("button", { name: "Undo" });
    const manageBtn = getByRole("button", { name: "Manage filters" });
    expect(undoBtn).toBeTruthy();
    expect(manageBtn).toBeTruthy();

    fireEvent.click(manageBtn);
    expect(onManage).toHaveBeenCalledTimes(1);
    expect(onUndo).not.toHaveBeenCalled();
    expect(queryByText("Muted “AI hype” · 4 unread hidden")).toBeNull();
  });
});

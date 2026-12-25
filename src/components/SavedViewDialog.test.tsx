// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import type { SavedView, SavedViewPreview } from "../types";

const apiMock = vi.hoisted(() => ({
  previewSavedView: vi.fn<(q: string) => Promise<SavedViewPreview>>(),
  createSavedView: vi.fn(),
  updateSavedView: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return { ...actual, ...apiMock };
});

import SavedViewDialog from "./SavedViewDialog";

describe("SavedViewDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMock.previewSavedView.mockResolvedValue({
      validation: {
        valid: true,
        error: null,
        suggestion: null,
        invalidToken: null,
        operatorCount: 2,
        freeTextTerms: 1,
      },
      totalCount: 42,
      unreadCount: 12,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("validates query live, appends operator chips, and submits a new smart view", async () => {
    const saved: SavedView = {
      id: 7,
      name: "Unread AI Research",
      icon: "sparkle",
      queryText: "state:unread reasoning",
      searchMode: "dsl",
      sortOrder: 0,
      pinned: true,
      createdAt: "2026-04-01T00:00:00Z",
      updatedAt: "2026-04-01T00:00:00Z",
    };
    apiMock.createSavedView.mockResolvedValue(saved);
    const onSaved = vi.fn();
    const onClose = vi.fn();

    render(<SavedViewDialog onSaved={onSaved} onClose={onClose} />);

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Unread AI Research" },
    });
    fireEvent.click(screen.getByRole("button", { name: "state:unread" }));
    fireEvent.change(screen.getByLabelText("Query"), {
      target: { value: "state:unread reasoning" },
    });

    await waitFor(() => {
      expect(screen.getByText("42 matching articles")).toBeTruthy();
    });

    const saveBtn = screen.getByRole("button", { name: "Save Smart View" });
    expect((saveBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(apiMock.createSavedView).toHaveBeenCalledWith({
        name: "Unread AI Research",
        icon: "sparkle",
        queryText: "state:unread reasoning",
        searchMode: "dsl",
        pinned: true,
      });
    });
    expect(onSaved).toHaveBeenCalledWith(saved);
    expect(onClose).toHaveBeenCalled();
  });

  it("shows validation error and disables save on invalid DSL query", async () => {
    apiMock.previewSavedView.mockResolvedValue({
      validation: {
        valid: false,
        error: "Unknown operator: foo:",
        suggestion: "Try state:, tag:, feed:, folder:, has:, or saved:",
        invalidToken: "foo:bar",
        operatorCount: 0,
        freeTextTerms: 0,
      },
      totalCount: 0,
      unreadCount: 0,
    });

    render(<SavedViewDialog onSaved={vi.fn()} onClose={vi.fn()} />);

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Broken View" },
    });
    fireEvent.change(screen.getByLabelText("Query"), {
      target: { value: "foo:bar" },
    });

    await waitFor(() => {
      expect(screen.getByText(/Unknown operator: foo:/)).toBeTruthy();
    });

    const saveBtn = screen.getByRole("button", {
      name: "Save Smart View",
    }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
  });

  it("closes the icon menu on Escape before closing the dialog", () => {
    const onClose = vi.fn();
    render(<SavedViewDialog onSaved={vi.fn()} onClose={onClose} />);

    fireEvent.click(screen.getByRole("button", { name: "Choose icon" }));
    expect(screen.getByRole("menu", { name: "Choose icon" })).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "Choose icon" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("clears stale preview count, surfaces error, and disables save when preview rejects", async () => {
    const onClose = vi.fn();
    render(<SavedViewDialog onSaved={vi.fn()} onClose={onClose} />);

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "My View" },
    });
    fireEvent.change(screen.getByLabelText("Query"), {
      target: { value: "state:unread" },
    });
    await waitFor(() => {
      expect(screen.getByText("42 matching articles")).toBeTruthy();
    });

    const saveBtn = screen.getByRole("button", {
      name: "Save Smart View",
    }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);

    // Changing the query immediately disables save while debouncing so stale validity cannot submit.
    apiMock.previewSavedView.mockRejectedValueOnce(new Error("Preview failed"));
    fireEvent.change(screen.getByLabelText("Query"), {
      target: { value: "state:starred" },
    });
    expect(saveBtn.disabled).toBe(true);

    await waitFor(() => {
      expect(screen.getByText("Preview failed")).toBeTruthy();
    });
    expect(screen.queryByText("42 matching articles")).toBeNull();
    expect(saveBtn.disabled).toBe(true);
  });
});

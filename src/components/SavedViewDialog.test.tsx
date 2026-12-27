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

  it("manages icon menu focus, circular keyboard navigation, localized labels, and restores focus on close", () => {
    render(<SavedViewDialog onSaved={vi.fn()} onClose={vi.fn()} />);

    const trigger = screen.getByRole("button", { name: "Choose icon" });
    fireEvent.click(trigger);

    const menu = screen.getByRole("menu", { name: "Choose icon" });
    const items = screen.getAllByRole("menuitemradio");
    expect(items.length).toBe(8);
    // Focus lands on the currently checked menuitemradio ("Sparkle")
    expect(document.activeElement).toBe(items[0]);
    expect(items[0].getAttribute("aria-checked")).toBe("true");
    // Localized human-readable labels, never raw English slugs like "book-open"
    const labels = items.map((el) => el.getAttribute("aria-label"));
    expect(labels).not.toContain("book-open");
    expect(labels).not.toContain("sparkle");
    expect(labels).toContain("Open book");
    expect(labels).toContain("Sparkle");

    // Circular ArrowDown / ArrowRight / ArrowUp / ArrowLeft / Home / End navigation
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: "ArrowRight" });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(menu, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(items[items.length - 1]);
    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(items[items.length - 1]);

    // Escape closes menu and restores focus to trigger button
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "Choose icon" })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Selecting an icon closes menu and restores focus to trigger button
    fireEvent.click(trigger);
    const openBookItem = screen.getByRole("menuitemradio", {
      name: "Open book",
    });
    fireEvent.click(openBookItem);
    expect(screen.queryByRole("menu", { name: "Choose icon" })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Clicking outside inside dialog closes menu and restores focus to trigger
    fireEvent.click(trigger);
    expect(screen.getByRole("menu", { name: "Choose icon" })).toBeTruthy();
    fireEvent.click(screen.getByRole("dialog"));
    expect(screen.queryByRole("menu", { name: "Choose icon" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("links the query input to .sv-status-row via aria-describedby and sets aria-invalid on invalid query", async () => {
    apiMock.previewSavedView.mockResolvedValue({
      validation: {
        valid: false,
        error: "Unknown operator: bad:",
        suggestion: "Try tag:",
        invalidToken: "bad:1",
        operatorCount: 0,
        freeTextTerms: 0,
      },
      totalCount: 0,
      unreadCount: 0,
    });

    render(<SavedViewDialog onSaved={vi.fn()} onClose={vi.fn()} />);
    const queryInput = screen.getByLabelText("Query");
    const describedById = queryInput.getAttribute("aria-describedby");
    expect(describedById).toBeTruthy();
    const statusRow = document.getElementById(describedById as string);
    expect(statusRow?.classList.contains("sv-status-row")).toBe(true);

    fireEvent.change(queryInput, { target: { value: "bad:1" } });

    await waitFor(() => {
      expect(queryInput.getAttribute("aria-invalid")).toBe("true");
      expect(statusRow?.textContent).toContain("Unknown operator: bad:");
    });
  });

  it("applies one-click scene templates without overwriting a user-typed name and supports grouped operator chips", async () => {
    render(<SavedViewDialog onSaved={vi.fn()} onClose={vi.fn()} />);

    const nameInput = screen.getByLabelText("Name") as HTMLInputElement;
    const queryInput = screen.getByLabelText("Query") as HTMLInputElement;

    // Clicking a template when Name is empty fills both Name and Query and triggers live preview
    const aiTemplateBtn = screen.getByRole("button", {
      name: "Today's AI Must-Reads",
    });
    fireEvent.click(aiTemplateBtn);
    expect(nameInput.value).toBe("Today's AI Must-Reads");
    expect(queryInput.value).toBe(
      "state:unread triage:must_read score:>=80 saved:7d..",
    );
    expect(aiTemplateBtn.getAttribute("aria-pressed")).toBe("true");

    await waitFor(() => {
      expect(apiMock.previewSavedView).toHaveBeenCalledWith(
        "state:unread triage:must_read score:>=80 saved:7d..",
      );
      expect(screen.getByText("42 matching articles")).toBeTruthy();
    });

    // When the user has typed a custom name, clicking another template preserves their name
    fireEvent.change(nameInput, { target: { value: "My Commute Queue" } });
    fireEvent.click(screen.getByRole("button", { name: "Top Podcasts" }));
    expect(nameInput.value).toBe("My Commute Queue");
    expect(queryInput.value).toBe("type:podcast score:>=85 state:unread");

    // Clicking grouped new operator chips appends them and restores focus to query input
    fireEvent.click(screen.getByRole("button", { name: "has:audio" }));
    expect(queryInput.value).toBe(
      "type:podcast score:>=85 state:unread has:audio",
    );
    expect(document.activeElement).toBe(queryInput);

    fireEvent.click(screen.getByRole("button", { name: "author:" }));
    expect(queryInput.value).toBe(
      "type:podcast score:>=85 state:unread has:audio author:",
    );
  });
});

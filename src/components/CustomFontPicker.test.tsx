// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import { sanitizeCustomFont } from "../store";
import CustomFontPicker from "./CustomFontPicker";

const { listSystemFontsMock } = vi.hoisted(() => ({
  listSystemFontsMock: vi.fn<() => Promise<string[]>>(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listSystemFonts: () => listSystemFontsMock(),
  };
});

function renderPicker(
  props: {
    value?: string;
    onChange?: (v: string) => void;
    variant?: "popover" | "settings";
  } = {},
) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onChange = props.onChange ?? vi.fn();
  const res = render(
    <QueryClientProvider client={qc}>
      <CustomFontPicker
        value={props.value ?? ""}
        onChange={onChange}
        variant={props.variant ?? "settings"}
      />
    </QueryClientProvider>,
  );
  return { ...res, onChange };
}

function SanitizedControlledPicker({
  initialValue,
  variant,
  onCommit,
}: {
  initialValue: string;
  variant: "popover" | "settings";
  onCommit: (sanitized: string) => void;
}) {
  const [val, setVal] = useState(initialValue);
  return (
    <CustomFontPicker
      value={val}
      variant={variant}
      onChange={(raw) => {
        const cleaned = sanitizeCustomFont(raw);
        onCommit(cleaned);
        setVal(cleaned);
      }}
    />
  );
}

function renderSanitizedControlledPicker(
  initialValue = "",
  variant: "popover" | "settings" = "settings",
) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onCommit = vi.fn<(sanitized: string) => void>();

  const res = render(
    <QueryClientProvider client={qc}>
      <SanitizedControlledPicker
        initialValue={initialValue}
        variant={variant}
        onCommit={onCommit}
      />
    </QueryClientProvider>,
  );
  return { ...res, onCommit };
}

function typeCharByChar(input: HTMLInputElement, text: string) {
  let acc = input.value;
  for (const ch of text) {
    acc += ch;
    fireEvent.change(input, { target: { value: acc } });
  }
}

describe("CustomFontPicker", () => {
  beforeEach(() => {
    listSystemFontsMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it("is collapsed by default, expands on demand, filters, selects a font and auto-collapses", async () => {
    listSystemFontsMock.mockResolvedValue([
      "Georgia",
      "Iowan Old Style",
      "Noto Serif CJK SC",
      "PingFang SC",
    ]);

    const onChange = vi.fn();
    const { container } = renderPicker({
      value: "Georgia",
      onChange,
      variant: "settings",
    });

    // Collapsed by default: displays current font, no listbox or search rendered
    const combobox = screen.getByRole("combobox", {
      name: "Custom font family",
    }) as HTMLInputElement;
    expect(combobox.value).toBe("Georgia");
    expect(combobox.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(container.querySelector(".custom-font-search")).toBeNull();

    // Expanding via toggle button opens the dropdown and loads system fonts
    const toggleBtn = screen.getByRole("button", { name: "Choose local font" });
    fireEvent.click(toggleBtn);
    expect(combobox.getAttribute("aria-expanded")).toBe("true");

    await waitFor(() => {
      expect(screen.getByRole("option", { name: "PingFang SC" })).toBeTruthy();
    });

    const activeOpt = screen.getByRole("option", { name: /Georgia/ });
    expect(activeOpt.getAttribute("aria-selected")).toBe("true");

    // Search filters case-insensitively
    const search = container.querySelector(
      ".custom-font-search",
    ) as HTMLInputElement;
    fireEvent.change(search, { target: { value: "cjk" } });
    expect(
      screen.getByRole("option", { name: "Noto Serif CJK SC" }),
    ).toBeTruthy();
    expect(screen.queryByRole("option", { name: "PingFang SC" })).toBeNull();

    // Clicking a font selects it immediately and collapses the dropdown
    fireEvent.click(screen.getByRole("option", { name: "Noto Serif CJK SC" }));
    expect(onChange).toHaveBeenCalledWith("Noto Serif CJK SC");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(combobox.getAttribute("aria-expanded")).toBe("false");

    // Manual input still works for custom fallback chains (flushes on blur)
    const manualInput = container.querySelector(
      ".custom-font-manual-input",
    ) as HTMLInputElement;
    fireEvent.focus(manualInput);
    fireEvent.change(manualInput, {
      target: { value: "Palatino, Songti SC" },
    });
    fireEvent.blur(manualInput);
    expect(onChange).toHaveBeenCalledWith("Palatino, Songti SC");
  });

  it("closes dropdown on Escape, outside click, and toggle button, and supports clear button", async () => {
    listSystemFontsMock.mockResolvedValue(["Georgia", "PingFang SC"]);

    const onChange = vi.fn();
    renderPicker({
      value: "Georgia",
      onChange,
      variant: "settings",
    });

    const combobox = screen.getByRole("combobox", {
      name: "Custom font family",
    }) as HTMLInputElement;

    // Focus opens the dropdown
    fireEvent.focus(combobox);
    await waitFor(() => {
      expect(screen.getByRole("option", { name: "PingFang SC" })).toBeTruthy();
    });

    // Escape closes the dropdown and keeps focus on combobox without reopening
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(combobox.getAttribute("aria-expanded")).toBe("false");

    // Clicking the already-focused combobox re-opens the dropdown
    fireEvent.click(combobox);
    expect(screen.getByRole("listbox")).toBeTruthy();

    // Clicking outside collapses the dropdown
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("listbox")).toBeNull();

    // ArrowDown while closed opens the dropdown
    fireEvent.keyDown(combobox, { key: "ArrowDown" });
    expect(screen.getByRole("listbox")).toBeTruthy();

    // Clicking toggle button while open collapses it
    const closeToggle = screen.getByRole("button", {
      name: "Hide local fonts",
    });
    fireEvent.click(closeToggle);
    expect(screen.queryByRole("listbox")).toBeNull();

    // Clear button resets the custom font without expanding the dropdown
    const clearBtn = screen.getByRole("button", { name: "Clear custom font" });
    fireEvent.click(clearBtn);
    expect(onChange).toHaveBeenCalledWith("");
    expect(combobox.value).toBe("");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("degrades gracefully to manual input when local font enumeration fails", async () => {
    listSystemFontsMock.mockRejectedValue(new Error("unavailable"));

    const onChange = vi.fn();
    const { container } = renderPicker({
      value: "",
      onChange,
      variant: "popover",
    });

    // Collapsed by default — unavailable message is not shown until opened
    expect(screen.queryByText(/Local font list unavailable/i)).toBeNull();

    const manualInput = container.querySelector(
      ".reader-typo-custom-input",
    ) as HTMLInputElement;
    expect(manualInput).toBeTruthy();
    fireEvent.focus(manualInput);

    await waitFor(() => {
      expect(screen.getByText(/Local font list unavailable/i)).toBeTruthy();
    });

    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.change(manualInput, { target: { value: "Baskerville" } });
    fireEvent.keyDown(manualInput, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("Baskerville");
  });

  it("preserves spaces while typing multi-word fonts and fallback stacks with sanitizeCustomFont and debounces commits", () => {
    vi.useFakeTimers();
    listSystemFontsMock.mockResolvedValue([]);

    const { container, onCommit } = renderSanitizedControlledPicker("");
    const manualInput = container.querySelector(
      ".custom-font-manual-input",
    ) as HTMLInputElement;

    fireEvent.focus(manualInput);

    // Type "PingFang " then let the debounce fire mid-word — trailing space must stay intact while focused
    typeCharByChar(manualInput, "PingFang ");
    expect(manualInput.value).toBe("PingFang ");
    expect(onCommit).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenLastCalledWith("PingFang");
    expect(manualInput.value).toBe("PingFang ");

    // Continue typing "SC" — debounced into a single commit
    typeCharByChar(manualInput, "SC");
    expect(manualInput.value).toBe("PingFang SC");
    expect(onCommit).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(onCommit).toHaveBeenCalledTimes(2);
    expect(onCommit).toHaveBeenLastCalledWith("PingFang SC");

    // Clear and type a comma-separated fallback stack character by character
    fireEvent.change(manualInput, { target: { value: "" } });
    typeCharByChar(manualInput, "Georgia, PingFang SC");
    expect(manualInput.value).toBe("Georgia, PingFang SC");
    expect(onCommit).toHaveBeenCalledTimes(2);

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(onCommit).toHaveBeenCalledTimes(3);
    expect(onCommit).toHaveBeenLastCalledWith("Georgia, PingFang SC");
  });

  it("flushes immediately on Enter and blur, and normalizes sanitized draft on blur", () => {
    vi.useFakeTimers();
    listSystemFontsMock.mockResolvedValue([]);

    const { container, onCommit } = renderSanitizedControlledPicker("Georgia");
    const manualInput = container.querySelector(
      ".custom-font-manual-input",
    ) as HTMLInputElement;

    // Immediate commit on Enter cancels pending timer
    fireEvent.focus(manualInput);
    fireEvent.change(manualInput, { target: { value: "PingFang SC" } });
    expect(onCommit).not.toHaveBeenCalled();

    fireEvent.keyDown(manualInput, { key: "Enter" });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenLastCalledWith("PingFang SC");

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(onCommit).toHaveBeenCalledTimes(1);

    // Stripped CSS metacharacters and extra trailing spaces normalize on blur
    // even when the sanitized value matches the already-committed value.
    fireEvent.change(manualInput, { target: { value: "PingFang SC;   " } });
    expect(manualInput.value).toBe("PingFang SC;   ");
    fireEvent.blur(manualInput);
    expect(onCommit).toHaveBeenCalledTimes(2);
    expect(onCommit).toHaveBeenLastCalledWith("PingFang SC");
    expect(manualInput.value).toBe("PingFang SC");
  });

  it("flushes pending dirty draft on unmount without double-committing", () => {
    vi.useFakeTimers();
    listSystemFontsMock.mockResolvedValue([]);

    const onChange = vi.fn();
    const { container, unmount } = renderPicker({
      value: "",
      onChange,
      variant: "popover",
    });
    const manualInput = container.querySelector(
      ".reader-typo-custom-input",
    ) as HTMLInputElement;

    fireEvent.focus(manualInput);
    fireEvent.change(manualInput, { target: { value: "Iowan Old Style" } });
    expect(onChange).not.toHaveBeenCalled();

    unmount();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("Iowan Old Style");

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("cancels pending manual debounce timer and updates draft when selecting a system font", async () => {
    listSystemFontsMock.mockResolvedValue([
      "Georgia",
      "Iowan Old Style",
      "PingFang SC",
    ]);

    const onChange = vi.fn();
    const { container } = renderPicker({
      value: "Georgia",
      onChange,
      variant: "settings",
    });

    fireEvent.click(screen.getByRole("button", { name: "Choose local font" }));

    await waitFor(() => {
      expect(screen.getByRole("option", { name: "PingFang SC" })).toBeTruthy();
    });

    vi.useFakeTimers();

    const manualInput = container.querySelector(
      ".custom-font-manual-input",
    ) as HTMLInputElement;
    const search = container.querySelector(
      ".custom-font-search",
    ) as HTMLInputElement;

    // Start editing manual input, then select a font via search keyboard Enter before debounce fires
    fireEvent.change(manualInput, { target: { value: "Unsaved Draft" } });
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("Iowan Old Style");
    expect(manualInput.value).toBe("Iowan Old Style");
    expect(screen.queryByRole("listbox")).toBeNull();

    // Pending debounce timer from "Unsaved Draft" must not fire
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("applies active class and scrolls active option into view on ArrowDown and ArrowUp", async () => {
    listSystemFontsMock.mockResolvedValue([
      "Georgia",
      "Iowan Old Style",
      "Noto Serif CJK SC",
      "PingFang SC",
    ]);

    const scrollIntoViewMock = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoViewMock;

    try {
      const { container } = renderPicker({
        value: "Georgia",
        variant: "settings",
      });

      fireEvent.click(
        screen.getByRole("button", { name: "Choose local font" }),
      );

      await waitFor(() => {
        expect(
          screen.getByRole("option", { name: "PingFang SC" }),
        ).toBeTruthy();
      });

      const search = container.querySelector(
        ".custom-font-search",
      ) as HTMLInputElement;
      const options = screen.getAllByRole("option");

      expect(options[0].classList.contains("on")).toBe(true);
      expect(options[0].classList.contains("active")).toBe(false);

      // ArrowDown activates index 0 ("Georgia", which is also selected -> .on.active)
      fireEvent.keyDown(search, { key: "ArrowDown" });
      expect(options[0].classList.contains("on")).toBe(true);
      expect(options[0].classList.contains("active")).toBe(true);
      expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
      expect(scrollIntoViewMock).toHaveBeenLastCalledWith({ block: "nearest" });

      // ArrowDown moves to index 1 ("Iowan Old Style")
      fireEvent.keyDown(search, { key: "ArrowDown" });
      expect(options[0].classList.contains("active")).toBe(false);
      expect(options[1].classList.contains("active")).toBe(true);
      expect(scrollIntoViewMock).toHaveBeenCalledTimes(2);
      expect(scrollIntoViewMock).toHaveBeenLastCalledWith({ block: "nearest" });

      // ArrowUp moves back to index 0, then wraps to last option (index 3)
      fireEvent.keyDown(search, { key: "ArrowUp" });
      expect(options[0].classList.contains("active")).toBe(true);
      expect(options[1].classList.contains("active")).toBe(false);

      fireEvent.keyDown(search, { key: "ArrowUp" });
      expect(options[3].classList.contains("active")).toBe(true);
      expect(options[0].classList.contains("active")).toBe(false);
      expect(scrollIntoViewMock).toHaveBeenCalledTimes(4);
      expect(scrollIntoViewMock).toHaveBeenLastCalledWith({ block: "nearest" });
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("resets list navigation when the combobox text changes so Enter commits the typed value", async () => {
    listSystemFontsMock.mockResolvedValue(["Georgia", "PingFang SC"]);

    const onChange = vi.fn();
    renderPicker({ value: "Georgia", onChange, variant: "settings" });

    const combobox = screen.getByRole("combobox", {
      name: "Custom font family",
    }) as HTMLInputElement;

    fireEvent.focus(combobox);
    await waitFor(() => {
      expect(screen.getByRole("option", { name: "PingFang SC" })).toBeTruthy();
    });

    fireEvent.keyDown(combobox, { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[0].classList.contains("active")).toBe(
      true,
    );

    // Typing a manual fallback chain must clear the stale active option so
    // Enter commits the typed text instead of selecting a leftover option.
    fireEvent.change(combobox, { target: { value: "Palatino, Songti SC" } });
    expect(screen.getAllByRole("option")[0].classList.contains("active")).toBe(
      false,
    );

    fireEvent.keyDown(combobox, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("Palatino, Songti SC");
    expect(onChange).not.toHaveBeenCalledWith("Georgia");
  });

  it("closes the dropdown when focus leaves the picker", async () => {
    listSystemFontsMock.mockResolvedValue(["Georgia", "PingFang SC"]);
    renderPicker({ value: "Georgia", variant: "settings" });

    const combobox = screen.getByRole("combobox", {
      name: "Custom font family",
    }) as HTMLInputElement;

    fireEvent.focus(combobox);
    await waitFor(() => {
      expect(screen.getByRole("option", { name: "PingFang SC" })).toBeTruthy();
    });

    fireEvent.blur(combobox, { relatedTarget: document.body });
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("resets the dropdown search filter after closing", async () => {
    listSystemFontsMock.mockResolvedValue(["Georgia", "PingFang SC"]);
    const { container } = renderPicker({
      value: "Georgia",
      variant: "settings",
    });

    const combobox = screen.getByRole("combobox", {
      name: "Custom font family",
    }) as HTMLInputElement;

    fireEvent.focus(combobox);
    await waitFor(() => {
      expect(screen.getByRole("option", { name: "PingFang SC" })).toBeTruthy();
    });

    const search = container.querySelector(
      ".custom-font-search",
    ) as HTMLInputElement;
    fireEvent.change(search, { target: { value: "ping" } });
    expect(screen.queryByRole("option", { name: "Georgia" })).toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();

    fireEvent.click(combobox);
    expect(screen.getByRole("option", { name: "Georgia" })).toBeTruthy();
    expect(
      (container.querySelector(".custom-font-search") as HTMLInputElement)
        .value,
    ).toBe("");
  });

  it("exposes valid WAI-ARIA combobox attributes on the search input for non-empty and empty results", async () => {
    listSystemFontsMock.mockResolvedValue([
      "Georgia",
      "Iowan Old Style",
      "PingFang SC",
    ]);

    const { container } = renderPicker({
      value: "Georgia",
      variant: "settings",
    });

    fireEvent.click(screen.getByRole("button", { name: "Choose local font" }));

    await waitFor(() => {
      expect(screen.getByRole("option", { name: "PingFang SC" })).toBeTruthy();
    });

    const search = container.querySelector(
      ".custom-font-search",
    ) as HTMLInputElement;
    const listbox = screen.getByRole("listbox");
    const options = screen.getAllByRole("option");

    // Non-empty filtered results: valid combobox semantics referencing mounted listbox
    expect(search.getAttribute("role")).toBe("combobox");
    expect(search.getAttribute("aria-autocomplete")).toBe("list");
    expect(search.getAttribute("aria-expanded")).toBe("true");
    expect(search.getAttribute("aria-controls")).toBe(listbox.id);
    expect(search.hasAttribute("aria-activedescendant")).toBe(false);

    // ArrowDown updates aria-activedescendant to the active option's unique id
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(search.getAttribute("aria-activedescendant")).toBe(options[0].id);

    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(search.getAttribute("aria-activedescendant")).toBe(options[1].id);

    // Empty filtered results: aria-expanded becomes false, aria-controls and aria-activedescendant omitted
    fireEvent.change(search, { target: { value: "NonExistentFontXYZ" } });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(search.getAttribute("aria-expanded")).toBe("false");
    expect(search.hasAttribute("aria-controls")).toBe(false);
    expect(search.hasAttribute("aria-activedescendant")).toBe(false);

    // Clearing the filter restores expanded state and aria-controls while keeping active index reset
    fireEvent.change(search, { target: { value: "" } });
    const restoredListbox = screen.getByRole("listbox");
    expect(search.getAttribute("aria-expanded")).toBe("true");
    expect(search.getAttribute("aria-controls")).toBe(restoredListbox.id);
    expect(search.hasAttribute("aria-activedescendant")).toBe(false);
  });

  it("supports ArrowDown, ArrowUp, Home, End keyboard navigation and roving tabIndex in the listbox", async () => {
    listSystemFontsMock.mockResolvedValue([
      "Georgia",
      "Iowan Old Style",
      "Noto Serif CJK SC",
      "PingFang SC",
    ]);

    const onChange = vi.fn();
    renderPicker({
      value: "Georgia",
      onChange,
      variant: "settings",
    });

    const combobox = screen.getByRole("combobox", {
      name: "Custom font family",
    }) as HTMLInputElement;

    fireEvent.click(screen.getByRole("button", { name: "Choose local font" }));

    await waitFor(() => {
      expect(screen.getByRole("option", { name: "PingFang SC" })).toBeTruthy();
    });

    const listbox = screen.getByRole("listbox");
    const options = screen.getAllByRole("option") as HTMLButtonElement[];

    // Initial roving tabIndex: first option is focusable, others are -1
    expect(options.map((opt) => opt.tabIndex)).toEqual([0, -1, -1, -1]);

    // Tabbing into the listbox focuses option 0
    act(() => {
      options[0].focus();
    });
    expect(document.activeElement).toBe(options[0]);
    expect(options[0].classList.contains("active")).toBe(true);

    // ArrowDown moves focus and roving tabIndex to option 1
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    expect(document.activeElement).toBe(options[1]);
    expect(options.map((opt) => opt.tabIndex)).toEqual([-1, 0, -1, -1]);
    expect(options[1].classList.contains("active")).toBe(true);

    // End jumps to the last option (index 3)
    fireEvent.keyDown(listbox, { key: "End" });
    expect(document.activeElement).toBe(options[3]);
    expect(options.map((opt) => opt.tabIndex)).toEqual([-1, -1, -1, 0]);
    expect(options[3].classList.contains("active")).toBe(true);

    // ArrowDown from the last option wraps around to option 0
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    expect(document.activeElement).toBe(options[0]);
    expect(options.map((opt) => opt.tabIndex)).toEqual([0, -1, -1, -1]);

    // ArrowUp from option 0 wraps around to the last option (index 3)
    fireEvent.keyDown(listbox, { key: "ArrowUp" });
    expect(document.activeElement).toBe(options[3]);
    expect(options.map((opt) => opt.tabIndex)).toEqual([-1, -1, -1, 0]);

    // Home jumps back to the first option (index 0)
    fireEvent.keyDown(listbox, { key: "Home" });
    expect(document.activeElement).toBe(options[0]);
    expect(options.map((opt) => opt.tabIndex)).toEqual([0, -1, -1, -1]);

    // Move to option 2 and activate via click (native button Enter/Space behavior)
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    expect(document.activeElement).toBe(options[2]);
    fireEvent.click(options[2]);
    expect(onChange).toHaveBeenCalledWith("Noto Serif CJK SC");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(combobox);
  });

  it("closes dropdown on Escape from the listbox and restores focus to the combobox input", async () => {
    listSystemFontsMock.mockResolvedValue(["Georgia", "PingFang SC"]);

    renderPicker({
      value: "Georgia",
      variant: "popover",
    });

    const combobox = screen.getByRole("combobox", {
      name: "Custom font family",
    }) as HTMLInputElement;

    fireEvent.click(screen.getByRole("button", { name: "Choose local font" }));

    await waitFor(() => {
      expect(screen.getByRole("option", { name: "PingFang SC" })).toBeTruthy();
    });

    const options = screen.getAllByRole("option") as HTMLButtonElement[];
    act(() => {
      options[0].focus();
    });
    expect(document.activeElement).toBe(options[0]);

    // Escape is not swallowed by the listbox handler; overlay Escape stack closes
    // the dropdown and restores focus to the combobox input without reopening.
    fireEvent.keyDown(options[0], { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(combobox.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(combobox);
  });
});

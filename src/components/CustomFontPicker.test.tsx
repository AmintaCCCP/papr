// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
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

describe("CustomFontPicker", () => {
  beforeEach(() => {
    listSystemFontsMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("lists, filters, and selects locally installed fonts while supporting manual input", async () => {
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

    // Clicking a font selects it
    fireEvent.click(screen.getByRole("option", { name: "Noto Serif CJK SC" }));
    expect(onChange).toHaveBeenCalledWith("Noto Serif CJK SC");

    // Manual input still works for custom fallback chains
    const manualInput = container.querySelector(
      ".custom-font-manual-input",
    ) as HTMLInputElement;
    fireEvent.change(manualInput, {
      target: { value: "Palatino, Songti SC" },
    });
    expect(onChange).toHaveBeenCalledWith("Palatino, Songti SC");
  });

  it("degrades gracefully to manual input when local font enumeration fails", async () => {
    listSystemFontsMock.mockRejectedValue(new Error("unavailable"));

    const onChange = vi.fn();
    const { container } = renderPicker({
      value: "",
      onChange,
      variant: "popover",
    });

    await waitFor(() => {
      expect(screen.getByText(/Local font list unavailable/i)).toBeTruthy();
    });

    expect(screen.queryByRole("listbox")).toBeNull();
    const manualInput = container.querySelector(
      ".reader-typo-custom-input",
    ) as HTMLInputElement;
    expect(manualInput).toBeTruthy();
    fireEvent.change(manualInput, { target: { value: "Baskerville" } });
    expect(onChange).toHaveBeenCalledWith("Baskerville");
  });
});

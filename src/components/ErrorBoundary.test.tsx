// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary } from "./ErrorBoundary";

function Boom(): never {
  throw new Error("boom");
}

describe("ErrorBoundary", () => {
  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.mode;
    vi.restoreAllMocks();
  });

  it("uses theme CSS custom properties with light fallbacks in light mode", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    document.documentElement.dataset.mode = "light";

    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );

    const alert = screen.getByRole("alert");
    const button = screen.getByRole("button");
    expect(alert.style.background).toContain("var(--reader");
    expect(alert.style.color).toContain("var(--ink");
    expect(alert.style.background).not.toBe("rgb(22, 20, 15)");
    expect(button.style.border).toContain("var(--hair-strong");
    expect(button.style.background).toContain("var(--hover");
  });

  it("uses theme CSS custom properties with dark fallbacks in dark mode", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    document.documentElement.dataset.mode = "dark";

    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );

    const alert = screen.getByRole("alert");
    const button = screen.getByRole("button");
    expect(alert.style.background).toBe("var(--reader, #1D1E1F)");
    expect(alert.style.color).toBe("var(--ink, #EBE7E4)");
    expect(button.style.border).toContain("var(--hair-strong");
    expect(button.style.background).toContain("var(--hover");
  });
});

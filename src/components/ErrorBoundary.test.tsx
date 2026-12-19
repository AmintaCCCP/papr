// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary } from "./ErrorBoundary";

vi.hoisted(() => {
  if (
    typeof globalThis.localStorage === "undefined" ||
    typeof globalThis.localStorage?.getItem !== "function"
  ) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, String(v)),
        removeItem: (k: string) => void store.delete(k),
        clear: () => store.clear(),
      },
    });
  }
});

function Boom(): never {
  throw new Error("boom");
}

describe("ErrorBoundary", () => {
  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.mode;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders its children when nothing throws", () => {
    render(
      <ErrorBoundary>
        <span>safe content</span>
      </ErrorBoundary>,
    );

    expect(screen.getByText("safe content")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("removes the boot splash when rendering the fallback", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const splash = document.createElement("div");
    splash.id = "app-loading";
    document.body.appendChild(splash);

    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );

    expect(document.getElementById("app-loading")).toBeNull();
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("follows prefers-color-scheme when no explicit mode is set", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    delete document.documentElement.dataset.mode;
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));

    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );

    expect(screen.getByRole("alert").style.background).toBe(
      "var(--reader, #1D1E1F)",
    );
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

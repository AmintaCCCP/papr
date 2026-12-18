// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
        clear: () => store.clear(),
      },
    });
  }
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Bomb({ shouldThrow }: { shouldThrow: boolean }) {
  if (shouldThrow) throw new Error("synthetic pane crash");
  return <div data-testid="healthy-pane">Healthy content</div>;
}

function RefBomb({ flag }: { flag: { shouldThrow: boolean } }) {
  return <Bomb shouldThrow={flag.shouldThrow} />;
}

describe("ErrorBoundary", () => {
  it("isolates pane crashes and recovers locally via Retry without reloading the window", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const flag = { shouldThrow: true };

    render(
      <div>
        <div data-testid="sibling-pane">Sibling stays interactive</div>
        <ErrorBoundary variant="pane">
          <RefBomb flag={flag} />
        </ErrorBoundary>
      </div>,
    );

    expect(screen.getByTestId("sibling-pane")).toBeTruthy();
    const alert = screen.getByRole("alert");
    expect(alert.className).toContain("pane-error");
    expect(alert.style.background).toContain("var(--reader");
    expect(alert.style.color).toContain("var(--ink");

    flag.shouldThrow = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByTestId("healthy-pane")).toBeTruthy();
  });

  it("resets pane error state automatically when resetKeys change", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { rerender } = render(
      <ErrorBoundary variant="pane" resetKeys={[1]}>
        <Bomb shouldThrow={true} />
      </ErrorBoundary>,
    );

    expect(screen.getByRole("alert")).toBeTruthy();

    rerender(
      <ErrorBoundary variant="pane" resetKeys={[2]}>
        <Bomb shouldThrow={false} />
      </ErrorBoundary>,
    );

    expect(screen.getByTestId("healthy-pane")).toBeTruthy();
  });

  it("invokes onDismiss and clears error when Close is clicked on a modal pane boundary", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onDismiss = vi.fn();

    render(
      <ErrorBoundary
        variant="pane"
        className="pane-error--modal"
        onDismiss={onDismiss}
      >
        <Bomb shouldThrow={true} />
      </ErrorBoundary>,
    );

    const alert = screen.getByRole("alert");
    expect(alert.className).toContain("pane-error--modal");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("renders themed CSS variable fallbacks on the root safety-net boundary", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    render(
      <ErrorBoundary variant="root">
        <Bomb shouldThrow={true} />
      </ErrorBoundary>,
    );

    const alert = screen.getByRole("alert");
    expect(alert.style.background).toContain("var(--reader");
    expect(alert.style.color).toContain("var(--ink");
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  });
});

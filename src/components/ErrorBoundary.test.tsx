// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary } from "./ErrorBoundary";

function Bomb({ shouldThrow }: { shouldThrow: boolean }) {
  if (shouldThrow) throw new Error("synthetic pane crash");
  return <div data-testid="healthy-pane">Healthy content</div>;
}

function RefBomb({ flag }: { flag: { shouldThrow: boolean } }) {
  return <Bomb shouldThrow={flag.shouldThrow} />;
}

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

  it("removes the boot splash when rendering the root fallback", () => {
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

  it("registers modal overlayScope with data-papr-overlay, omits inline opaque background, and dismisses on Escape", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onDismiss = vi.fn();

    render(
      <ErrorBoundary
        variant="pane"
        className="pane-error--modal"
        overlayScope="modal"
        onDismiss={onDismiss}
      >
        <Bomb shouldThrow={true} />
      </ErrorBoundary>,
    );

    const alert = screen.getByRole("alert");
    expect(alert.getAttribute("data-papr-overlay")).toBe("modal");
    // Inline background is omitted so .pane-error--modal translucent scrim applies.
    expect(alert.style.background).toBe("");

    // Pressing Escape invokes onDismiss via registerOverlayEscape.
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("cleans up Escape registration on Retry so stale handlers never leak", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onDismiss = vi.fn();
    const flag = { shouldThrow: true };

    render(
      <ErrorBoundary
        variant="pane"
        className="pane-error--modal"
        overlayScope="modal"
        onDismiss={onDismiss}
      >
        <RefBomb flag={flag} />
      </ErrorBoundary>,
    );

    expect(screen.getByRole("alert").getAttribute("data-papr-overlay")).toBe(
      "modal",
    );

    flag.shouldThrow = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByTestId("healthy-pane")).toBeTruthy();

    // After recovery, Escape must no longer trigger onDismiss.
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(onDismiss).not.toHaveBeenCalled();
  });
});

// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { ListSkeleton, PaginationFooter, StateView } from "./StateView";

describe("StateView primitives", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  afterEach(cleanup);

  it("renders framed error StateView with alert role and primary/secondary actions", () => {
    const onRetry = vi.fn();
    const onSecondary = vi.fn();
    const { getByRole, getByText } = render(
      <StateView
        variant="error"
        framed
        title="Couldn't load briefings"
        description="Check your connection or local cache and try again."
        action={{
          label: "Retry",
          icon: "refresh",
          primary: true,
          onClick: onRetry,
        }}
        secondaryAction={{
          label: "Generate new briefing",
          onClick: onSecondary,
        }}
      />,
    );

    const alert = getByRole("alert");
    expect(alert.className).toContain("state-view--framed");
    expect(getByText("Couldn't load briefings")).toBeTruthy();

    fireEvent.click(getByRole("button", { name: "Retry" }));
    fireEvent.click(getByRole("button", { name: "Generate new briefing" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onSecondary).toHaveBeenCalledTimes(1);
  });

  it("renders ListSkeleton variants with status role and aria-busy", () => {
    const { container, rerender } = render(
      <ListSkeleton rows={4} variant="list" />,
    );
    expect(
      container.querySelector('[role="status"]')?.getAttribute("aria-busy"),
    ).toBe("true");
    expect(container.querySelectorAll(".sk-art")).toHaveLength(4);

    rerender(<ListSkeleton rows={3} variant="compact" />);
    expect(container.querySelectorAll(".sk-compact")).toHaveLength(3);

    rerender(<ListSkeleton variant="article" />);
    expect(container.querySelector(".sk-article")).toBeTruthy();
  });

  it("renders PaginationFooter loading, error retry, and idle states", () => {
    const onRetry = vi.fn();
    const { container, getByRole, rerender } = render(
      <PaginationFooter
        isFetchingNextPage={false}
        isFetchNextPageError={false}
        onRetry={onRetry}
      />,
    );
    expect(container.firstChild).toBeNull();

    rerender(
      <PaginationFooter
        isFetchingNextPage={true}
        isFetchNextPageError={false}
        onRetry={onRetry}
      />,
    );
    expect(getByRole("status").textContent).toContain("Loading more");

    rerender(
      <PaginationFooter
        isFetchingNextPage={false}
        isFetchNextPageError={true}
        onRetry={onRetry}
      />,
    );
    expect(getByRole("alert")).toBeTruthy();
    fireEvent.click(getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

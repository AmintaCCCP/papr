// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import FeedPreviewList, { type FeedPreviewItem } from "./FeedPreviewList";

const SAMPLE_ITEMS: FeedPreviewItem[] = Array.from({ length: 7 }, (_, i) => ({
  title: `Sample Item ${i + 1}`,
  url: `https://example.com/posts/${i + 1}`,
  summary: `Summary for post ${i + 1}`,
  publishedAt: `2026-04-0${i + 1}`,
}));

afterEach(() => {
  cleanup();
});

describe("FeedPreviewList", () => {
  it("renders up to 5 items by default in full mode with title, date, url, and summary", () => {
    const { container, getByText, queryByText } = render(
      <FeedPreviewList items={SAMPLE_ITEMS} />,
    );

    const list = container.querySelector(".html-preview-list");
    expect(list).toBeTruthy();

    const renderedItems = container.querySelectorAll(".html-preview-item");
    expect(renderedItems).toHaveLength(5);

    expect(getByText("Sample Item 1")).toBeTruthy();
    expect(getByText("2026-04-01")).toBeTruthy();
    expect(getByText("https://example.com/posts/1")).toBeTruthy();
    expect(getByText("Summary for post 1")).toBeTruthy();
    expect(getByText("Sample Item 5")).toBeTruthy();
    expect(queryByText("Sample Item 6")).toBeNull();
    expect(queryByText("Sample Item 7")).toBeNull();
  });

  it("omits optional meta and summary nodes when fields are null or missing", () => {
    const { container, getByText } = render(
      <FeedPreviewList
        items={[
          {
            title: "Title Only",
            url: null,
            summary: null,
            publishedAt: null,
          },
          {
            title: "Date Only",
            url: null,
            summary: null,
            publishedAt: "2026-04-10",
          },
        ]}
      />,
    );

    const items = container.querySelectorAll(".html-preview-item");
    expect(items).toHaveLength(2);
    expect(getByText("Title Only")).toBeTruthy();
    expect(items[0].querySelector(".html-preview-meta")).toBeNull();
    expect(items[0].querySelector(".html-preview-summary")).toBeNull();

    expect(items[1].querySelector(".html-preview-date")?.textContent).toBe(
      "2026-04-10",
    );
    expect(items[1].querySelector(".html-preview-url")).toBeNull();
  });

  it("renders compact mode with only title and url (omitting date and summary)", () => {
    const { container, getByText, queryByText } = render(
      <FeedPreviewList
        items={[
          SAMPLE_ITEMS[0],
          {
            title: "No URL Compact",
            url: null,
            summary: "Hidden summary",
            publishedAt: "2026-04-09",
          },
        ]}
        compact
      />,
    );

    expect(getByText("Sample Item 1")).toBeTruthy();
    expect(getByText("https://example.com/posts/1")).toBeTruthy();
    expect(queryByText("2026-04-01")).toBeNull();
    expect(queryByText("Summary for post 1")).toBeNull();

    const items = container.querySelectorAll(".html-preview-item");
    expect(items).toHaveLength(2);
    expect(items[0].querySelector(".html-preview-date")).toBeNull();
    expect(items[0].querySelector(".html-preview-summary")).toBeNull();
    expect(items[1].querySelector(".html-preview-meta")).toBeNull();
    expect(queryByText("Hidden summary")).toBeNull();
    expect(queryByText("2026-04-09")).toBeNull();
  });

  it("respects custom maxItems prop", () => {
    const { container } = render(
      <FeedPreviewList items={SAMPLE_ITEMS} maxItems={3} />,
    );
    expect(container.querySelectorAll(".html-preview-item")).toHaveLength(3);
  });
});

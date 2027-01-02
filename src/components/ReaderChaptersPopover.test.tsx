// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import ReaderChaptersPopover from "./ReaderChaptersPopover";

describe("ReaderChaptersPopover accessibility", () => {
  afterEach(() => {
    cleanup();
  });

  it("decouples header from role=menu via aria-labelledby, auto-focuses first chapter, and supports Arrow/Home/End navigation", () => {
    const onSelect = vi.fn();
    const chapters = [
      { startSec: 0, title: "Intro" },
      { startSec: 120, title: "Architecture" },
      { startSec: 360, title: "Outro" },
    ];

    const { container } = render(
      <ReaderChaptersPopover
        chapters={chapters}
        isThisEpisodePlaying={false}
        onSelectChapter={onSelect}
      />,
    );

    const header = container.querySelector(".podcast-chapters-header");
    const menu = screen.getByRole("menu");
    const ul = container.querySelector("ul.podcast-chapters-list");
    expect(header).toBeTruthy();
    expect(ul?.getAttribute("role")).toBe("none");
    expect(menu.contains(ul)).toBe(true);
    expect(menu.contains(header)).toBe(false);
    expect(header?.id).toBeTruthy();
    expect(menu.getAttribute("aria-labelledby")).toBe(header?.id);
    for (const li of Array.from(container.querySelectorAll("li"))) {
      expect(li.getAttribute("role")).toBe("none");
    }

    const items = screen.getAllByRole("menuitem");
    expect(items).toHaveLength(3);
    expect(document.activeElement).toBe(items[0]);

    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);

    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(items[2]);

    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(items[0]);

    fireEvent.click(items[1]);
    expect(onSelect).toHaveBeenCalledWith(120);
  });
});

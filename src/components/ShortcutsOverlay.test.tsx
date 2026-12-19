// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { SHORTCUT_GROUPS, SHORTCUTS } from "../lib/shortcuts";
import ShortcutsOverlay from "./ShortcutsOverlay";

describe("ShortcutsOverlay", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  afterEach(cleanup);

  it("renders all 6 categories and all 23 active shortcuts", () => {
    const { container, getByRole } = render(
      <ShortcutsOverlay onClose={vi.fn()} />,
    );
    expect(getByRole("dialog", { name: "Keyboard shortcuts" })).toBeTruthy();
    expect(container.querySelectorAll(".shortcuts-group")).toHaveLength(
      SHORTCUT_GROUPS.length,
    );
    expect(container.querySelectorAll(".s-shortcut")).toHaveLength(
      SHORTCUTS.length,
    );
  });

  it("closes on Escape or ? and restores focus to the trigger element", () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Trigger";
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const onClose = vi.fn();
    const { unmount } = render(<ShortcutsOverlay onClose={onClose} />);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "?" });
    expect(onClose).toHaveBeenCalledTimes(2);

    unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});

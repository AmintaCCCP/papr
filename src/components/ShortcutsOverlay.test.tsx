// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { SHORTCUT_GROUPS, SHORTCUTS } from "../lib/shortcuts";
import { useUi } from "../store";
import ShortcutsOverlay from "./ShortcutsOverlay";

describe("ShortcutsOverlay", () => {
  beforeEach(async () => {
    localStorage.clear();
    useUi.getState().resetAllShortcuts();
    useUi.getState().setPref({ characterShortcutsMode: "single" });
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

  it("switches character shortcut mode from the footer and updates badges and ? close behavior", () => {
    const onClose = vi.fn();
    const { getByLabelText, container, getByText } = render(
      <ShortcutsOverlay onClose={onClose} />,
    );

    const modeSelect = getByLabelText("Single-character shortcuts");
    fireEvent.change(modeSelect, { target: { value: "off" } });

    expect(useUi.getState().prefs.characterShortcutsMode).toBe("off");
    expect(getByText("Press Esc to close")).toBeTruthy();
    expect(container.querySelectorAll(".s-shortcut-off").length).toBe(16);

    // Bare ? no longer closes when character shortcuts are off
    fireEvent.keyDown(window, { key: "?" });
    expect(onClose).not.toHaveBeenCalled();

    // Escape still closes
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Switch to alt mode and verify Alt+? closes while bare ? does not
    fireEvent.change(modeSelect, { target: { value: "alt" } });
    fireEvent.keyDown(window, { key: "?" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, {
      key: "¿",
      code: "Slash",
      altKey: true,
      shiftKey: true,
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("reflects custom per-action shortcut overrides and disabled actions", () => {
    useUi.getState().setShortcutOverride("star", ["Mod", "Shift", "S"]);
    useUi.getState().setShortcutOverride("read-later", null);

    const { container } = render(<ShortcutsOverlay onClose={vi.fn()} />);
    expect(container.querySelectorAll(".s-shortcut-off")).toHaveLength(1);
  });
});

// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { useMenuKeyboard } from "./useMenuKeyboard";

function MenuHarness() {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const onKeyDown = useMenuKeyboard(menuRef, open);

  return (
    <div>
      <button
        ref={triggerRef}
        type="button"
        data-testid="trigger"
        onClick={() => setOpen((v) => !v)}
      >
        Open
      </button>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          onKeyDown={onKeyDown}
          onBlur={(e) => {
            if (!menuRef.current?.contains(e.relatedTarget as Node | null)) {
              setOpen(false);
            }
          }}
        >
          <button type="button" role="menuitem" disabled data-testid="disabled">
            Disabled
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="first"
            onClick={() => setOpen(false)}
          >
            First
          </button>
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked="false"
            data-testid="check"
          >
            Check
          </button>
          <select data-testid="select" defaultValue="a">
            <option value="a">A</option>
            <option value="b">B</option>
          </select>
          <button
            type="button"
            role="menuitemradio"
            aria-checked="false"
            data-testid="last"
          >
            Last
          </button>
        </div>
      )}
    </div>
  );
}

describe("useMenuKeyboard", () => {
  afterEach(() => {
    cleanup();
  });

  it("focuses the first enabled item (including checkbox/radio items) and restores focus on close", () => {
    const { getByTestId, queryByTestId } = render(<MenuHarness />);
    const trigger = getByTestId("trigger");
    trigger.focus();
    fireEvent.click(trigger);

    expect(document.activeElement).toBe(getByTestId("first"));

    fireEvent.keyDown(getByTestId("first"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(getByTestId("check"));

    fireEvent.keyDown(getByTestId("check"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(getByTestId("last"));

    fireEvent.keyDown(getByTestId("last"), { key: "Home" });
    expect(document.activeElement).toBe(getByTestId("first"));

    fireEvent.keyDown(getByTestId("first"), { key: "ArrowUp" });
    expect(document.activeElement).toBe(getByTestId("last"));

    // Closing the menu returns focus to the trigger.
    fireEvent.click(getByTestId("first"));
    expect(queryByTestId("first")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("leaves arrow keys alone while a select inside the menu has focus", () => {
    const { getByTestId } = render(<MenuHarness />);
    fireEvent.click(getByTestId("trigger"));

    const select = getByTestId("select") as HTMLSelectElement;
    select.focus();
    const event = new KeyboardEvent("keydown", {
      key: "ArrowDown",
      bubbles: true,
      cancelable: true,
    });
    select.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(select);
  });
});

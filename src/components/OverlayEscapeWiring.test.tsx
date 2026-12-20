// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import { registerOverlayEscape } from "../lib/overlay";
import ConfirmDialog from "./ConfirmDialog";

function Popover({ onEscape }: { onEscape: () => void }) {
  useEffect(() => registerOverlayEscape(onEscape), [onEscape]);
  return <div data-papr-overlay="popover">popover</div>;
}

describe("overlay Escape wiring", () => {
  afterEach(cleanup);

  it("lets a modal opened above a registered popover own Escape", () => {
    const closePopover = vi.fn();
    const closeDialog = vi.fn();
    render(
      <>
        <Popover onEscape={closePopover} />
        <ConfirmDialog
          title="Delete"
          message="Delete this item?"
          confirmLabel="Delete"
          onConfirm={() => {}}
          onClose={closeDialog}
        />
      </>,
    );

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(closeDialog).toHaveBeenCalledTimes(1);
    expect(closePopover).not.toHaveBeenCalled();
  });
});

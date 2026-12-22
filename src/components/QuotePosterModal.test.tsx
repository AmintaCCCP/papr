// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import * as save from "../lib/save";
import QuotePosterModal from "./QuotePosterModal";

function mockCanvasApi() {
  const ctx = {
    save: vi.fn(),
    restore: vi.fn(),
    scale: vi.fn(),
    createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arcTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn((t: string) => ({ width: t.length * 8 })),
  } as unknown as CanvasRenderingContext2D;

  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
    cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }));
  });
  return ctx;
}

describe("QuotePosterModal", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("updates canvas dimensions on aspect ratio switch, toggles note, copies PNG, and saves PNG", async () => {
    mockCanvasApi();
    const clipboardWrite = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { write: clipboardWrite },
      configurable: true,
    });
    class FakeClipboardItem {
      items: Record<string, Blob>;
      constructor(items: Record<string, Blob>) {
        this.items = items;
      }
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);

    const saveBinSpy = vi.spyOn(save, "saveBinaryFile").mockResolvedValue(true);
    const onClose = vi.fn();

    render(
      <QuotePosterModal
        input={{
          quote: "Calm typography invites deep reading.",
          note: "Great insight for readers",
          articleTitle: "Editorial Quiet",
          feedTitle: "Papr Blog",
          publishedAt: "2026-12-20",
        }}
        onClose={onClose}
      />,
    );

    const canvas = screen.getByLabelText(
      "Quote poster live preview",
    ) as HTMLCanvasElement;
    // Default 3:4 at 2x = 1080 x 1440
    expect(canvas.width).toBe(1080);
    expect(canvas.height).toBe(1440);

    // Switch to 16:9 -> 1600 x 900
    fireEvent.click(screen.getByRole("button", { name: "16:9" }));
    expect(canvas.width).toBe(1600);
    expect(canvas.height).toBe(900);

    // Switch style group to Dark Ink and select Obsidian Slate
    fireEvent.click(screen.getByRole("tab", { name: "Dark Ink" }));
    fireEvent.click(screen.getByRole("button", { name: "Obsidian Slate" }));

    // Toggle personal note visibility
    const noteCheckbox = screen.getByLabelText(
      "Include personal note",
    ) as HTMLInputElement;
    expect(noteCheckbox.checked).toBe(true);
    fireEvent.click(noteCheckbox);
    expect(noteCheckbox.checked).toBe(false);

    // Copy PNG via navigator.clipboard.write
    fireEvent.click(screen.getByRole("button", { name: "Copy PNG" }));
    await waitFor(() => expect(clipboardWrite).toHaveBeenCalledTimes(1));

    // Save PNG via trusted saveBinaryFile command
    fireEvent.click(screen.getByRole("button", { name: "Save PNG" }));
    await waitFor(() => expect(saveBinSpy).toHaveBeenCalledTimes(1));
    expect(saveBinSpy.mock.calls[0][1]).toContain("obsidian-slate.png");
    expect(saveBinSpy.mock.calls[0][3]).toEqual(["png"]);

    // Escape closes the modal
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

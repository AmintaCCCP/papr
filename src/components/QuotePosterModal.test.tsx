// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api";
import i18n from "../i18n";
import * as quotePosterCanvas from "../lib/quotePosterCanvas";
import * as save from "../lib/save";
import { useToasts } from "../toast";
import QuotePosterModal from "./QuotePosterModal";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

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
    Reflect.deleteProperty(document, "fonts");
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
    fireEvent.click(screen.getByRole("button", { name: "Dark Ink" }));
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

  it("redraws after template fonts load and cancels stale async renders on template switch", async () => {
    mockCanvasApi();
    const renderSpy = vi.spyOn(quotePosterCanvas, "renderQuotePoster");
    const firstFontLoad = createDeferred<void>();
    const secondFontLoad = createDeferred<void>();

    const fontSpy = vi
      .spyOn(quotePosterCanvas, "ensurePosterFontsLoaded")
      .mockImplementationOnce(() => firstFontLoad.promise)
      .mockImplementationOnce(() => secondFontLoad.promise);

    render(
      <QuotePosterModal
        input={{
          quote: "Typography is what language looks like.",
          articleTitle: "Type Matters",
        }}
        onClose={vi.fn()}
      />,
    );

    // Initial synchronous render ran immediately for warm-folio
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(renderSpy.mock.calls[0][2].templateId).toBe("warm-folio");
    expect(fontSpy).toHaveBeenCalledWith("warm-folio");

    // Switch to Broadsheet before warm-folio fonts resolve
    fireEvent.click(screen.getByRole("button", { name: "Broadsheet" }));
    expect(renderSpy).toHaveBeenCalledTimes(2);
    expect(renderSpy.mock.calls[1][2].templateId).toBe("broadsheet");
    expect(fontSpy).toHaveBeenCalledWith("broadsheet");

    // Resolving the stale warm-folio font promise must NOT trigger a redraw
    await act(async () => {
      firstFontLoad.resolve();
      await firstFontLoad.promise;
    });
    expect(renderSpy).toHaveBeenCalledTimes(2);

    // Resolving the active broadsheet font promise DOES trigger a redraw
    await act(async () => {
      secondFontLoad.resolve();
      await secondFontLoad.promise;
    });
    await waitFor(() => expect(renderSpy).toHaveBeenCalledTimes(3));
    expect(renderSpy.mock.calls[2][2].templateId).toBe("broadsheet");
  });

  it("awaits template font loading and redraws before encoding PNG on Copy and Save", async () => {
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
    const renderSpy = vi.spyOn(quotePosterCanvas, "renderQuotePoster");

    const mountFonts = createDeferred<void>();
    const copyFonts = createDeferred<void>();
    const saveFonts = createDeferred<void>();

    vi.spyOn(quotePosterCanvas, "ensurePosterFontsLoaded")
      .mockImplementationOnce(() => mountFonts.promise)
      .mockImplementationOnce(() => copyFonts.promise)
      .mockImplementationOnce(() => saveFonts.promise);

    render(
      <QuotePosterModal
        input={{
          quote: "Wait for fonts before exporting.",
          articleTitle: "Export Fidelity",
        }}
        onClose={vi.fn()}
      />,
    );

    // Let mount font load settle
    await act(async () => {
      mountFonts.resolve();
      await mountFonts.promise;
    });
    await waitFor(() => expect(renderSpy).toHaveBeenCalledTimes(2));

    // Trigger Copy PNG: must not write to clipboard until fonts finish loading
    fireEvent.click(screen.getByRole("button", { name: "Copy PNG" }));
    expect(clipboardWrite).not.toHaveBeenCalled();
    expect(renderSpy).toHaveBeenCalledTimes(2);

    await act(async () => {
      copyFonts.resolve();
      await copyFonts.promise;
    });
    await waitFor(() => expect(clipboardWrite).toHaveBeenCalledTimes(1));
    expect(renderSpy).toHaveBeenCalledTimes(3);

    // Trigger Save PNG: must not save until fonts finish loading
    fireEvent.click(screen.getByRole("button", { name: "Save PNG" }));
    expect(saveBinSpy).not.toHaveBeenCalled();
    expect(renderSpy).toHaveBeenCalledTimes(3);

    await act(async () => {
      saveFonts.resolve();
      await saveFonts.promise;
    });
    await waitFor(() => expect(saveBinSpy).toHaveBeenCalledTimes(1));
    expect(renderSpy).toHaveBeenCalledTimes(4);
  });

  it("exposes role=img with fallback text on preview canvas and role=group with aria-pressed on style filters", () => {
    mockCanvasApi();
    render(
      <QuotePosterModal
        input={{
          quote: "Accessibility is foundational.",
          articleTitle: "Inclusive Design",
        }}
        onClose={vi.fn()}
      />,
    );

    const canvas = screen.getByRole("img", {
      name: "Quote poster live preview",
    });
    expect(canvas.tagName).toBe("CANVAS");
    expect(canvas.textContent).toBe("Quote poster live preview");

    const styleGroup = screen.getByRole("group", { name: "Style" });
    expect(styleGroup).toBeTruthy();
    const paperBtn = screen.getByRole("button", { name: "Paper" });
    const darkInkBtn = screen.getByRole("button", { name: "Dark Ink" });
    expect(paperBtn.getAttribute("aria-pressed")).toBe("true");
    expect(darkInkBtn.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(darkInkBtn);
    expect(paperBtn.getAttribute("aria-pressed")).toBe("false");
    expect(darkInkBtn.getAttribute("aria-pressed")).toBe("true");
  });

  it("uses Tauri native api.copyImage when running in Tauri runtime without calling navigator.clipboard.write", async () => {
    mockCanvasApi();
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      "data:image/png;base64,iVBORw0KGgo=",
    );
    vi.spyOn(api, "isTauriRuntime").mockReturnValue(true);
    const copyImageSpy = vi
      .spyOn(api, "copyImage")
      .mockResolvedValue(undefined);
    const clipboardWrite = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { write: clipboardWrite },
      configurable: true,
    });

    render(
      <QuotePosterModal
        input={{
          quote: "Native desktop clipboard reliability.",
          articleTitle: "Desktop Craft",
        }}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy PNG" }));
    await waitFor(() =>
      expect(copyImageSpy).toHaveBeenCalledWith(
        "data:image/png;base64,iVBORw0KGgo=",
        null,
      ),
    );
    expect(clipboardWrite).not.toHaveBeenCalled();
  });

  it("shows copyUnsupported error toast in browser runtime when ClipboardItem is unavailable", async () => {
    mockCanvasApi();
    vi.spyOn(api, "isTauriRuntime").mockReturnValue(false);
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });
    vi.stubGlobal("ClipboardItem", undefined);
    useToasts.setState({ toasts: [] });

    render(
      <QuotePosterModal
        input={{
          quote: "Graceful fallback when clipboard API is absent.",
          articleTitle: "Web Fallback",
        }}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy PNG" }));
    await waitFor(() => {
      expect(
        useToasts.getState().toasts.some((item) => item.tone === "error"),
      ).toBe(true);
    });
  });
});

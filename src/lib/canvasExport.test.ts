import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../api";
import {
  canvasToPngBlob,
  canvasToPngBytes,
  copyCanvasPngToClipboard,
} from "./canvasExport";

// Minimal PNG bytes: [0x89, 0x50, 0x4e, 0x47] ("iVBORw==" in base64)
const SAMPLE_PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const SAMPLE_PNG_DATA_URL = "data:image/png;base64,iVBORw==";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("canvasToPngBlob", () => {
  it("encodes via canvas.toBlob when available", async () => {
    const expectedBlob = new Blob([SAMPLE_PNG_BYTES], { type: "image/png" });
    const toBlob = vi.fn((cb: BlobCallback, type?: string) => {
      expect(type).toBe("image/png");
      cb(expectedBlob);
    });
    const canvas = { toBlob } as unknown as HTMLCanvasElement;

    const blob = await canvasToPngBlob(canvas);
    expect(blob).toBe(expectedBlob);
    expect(toBlob).toHaveBeenCalledTimes(1);
  });

  it("rejects with default and custom error messages when canvas.toBlob yields null", async () => {
    const canvas = {
      toBlob: (cb: BlobCallback) => cb(null),
    } as unknown as HTMLCanvasElement;

    await expect(canvasToPngBlob(canvas)).rejects.toThrow(
      "Failed to encode PNG image",
    );
    await expect(
      canvasToPngBlob(canvas, "Failed to encode Article Info Card PNG blob"),
    ).rejects.toThrow("Failed to encode Article Info Card PNG blob");
  });

  it("falls back to canvas.toDataURL when canvas.toBlob is unavailable", async () => {
    const toDataURL = vi.fn((type?: string) => {
      expect(type).toBe("image/png");
      return SAMPLE_PNG_DATA_URL;
    });
    const canvas = {
      toBlob: undefined,
      toDataURL,
    } as unknown as HTMLCanvasElement;

    const blob = await canvasToPngBlob(canvas);
    expect(blob.type).toBe("image/png");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(SAMPLE_PNG_BYTES);
    expect(toDataURL).toHaveBeenCalledTimes(1);
  });
});

describe("canvasToPngBytes", () => {
  it("reads bytes via blob.arrayBuffer when available", async () => {
    const expectedBlob = new Blob([SAMPLE_PNG_BYTES], { type: "image/png" });
    const canvas = {
      toBlob: (cb: BlobCallback) => cb(expectedBlob),
    } as unknown as HTMLCanvasElement;

    const bytes = await canvasToPngBytes(canvas);
    expect(bytes).toEqual(SAMPLE_PNG_BYTES);
  });

  it("falls back to Response.arrayBuffer when blob.arrayBuffer is missing", async () => {
    const blobWithoutArrayBuffer = new Blob([SAMPLE_PNG_BYTES], {
      type: "image/png",
    });
    Object.defineProperty(blobWithoutArrayBuffer, "arrayBuffer", {
      value: undefined,
      configurable: true,
    });
    const toDataURL = vi.fn(() => SAMPLE_PNG_DATA_URL);
    const canvas = {
      toBlob: (cb: BlobCallback) => cb(blobWithoutArrayBuffer),
      toDataURL,
    } as unknown as HTMLCanvasElement;

    const bytes = await canvasToPngBytes(canvas);
    expect(bytes).toEqual(SAMPLE_PNG_BYTES);
    expect(toDataURL).not.toHaveBeenCalled();
  });

  it("falls back to canvas.toDataURL when both blob.arrayBuffer and Response are unavailable", async () => {
    const blobWithoutArrayBuffer = {
      type: "image/png",
    } as unknown as Blob;
    vi.stubGlobal("Response", undefined);
    const toDataURL = vi.fn(() => SAMPLE_PNG_DATA_URL);
    const canvas = {
      toBlob: (cb: BlobCallback) => cb(blobWithoutArrayBuffer),
      toDataURL,
    } as unknown as HTMLCanvasElement;

    const bytes = await canvasToPngBytes(canvas);
    expect(bytes).toEqual(SAMPLE_PNG_BYTES);
    expect(toDataURL).toHaveBeenCalledWith("image/png");
  });

  it("propagates custom errorMessage when encoding fails", async () => {
    const canvas = {
      toBlob: (cb: BlobCallback) => cb(null),
    } as unknown as HTMLCanvasElement;

    await expect(
      canvasToPngBytes(canvas, "Custom PNG failure"),
    ).rejects.toThrow("Custom PNG failure");
  });
});

describe("copyCanvasPngToClipboard", () => {
  it("uses api.copyImage in Tauri runtime and skips Web clipboard", async () => {
    vi.spyOn(api, "isTauriRuntime").mockReturnValue(true);
    const copyImageSpy = vi
      .spyOn(api, "copyImage")
      .mockResolvedValue(undefined);
    const toDataURL = vi.fn(() => SAMPLE_PNG_DATA_URL);
    const toBlob = vi.fn();
    const canvas = { toDataURL, toBlob } as unknown as HTMLCanvasElement;

    const result = await copyCanvasPngToClipboard(canvas);

    expect(result).toBe("copied");
    expect(toDataURL).toHaveBeenCalledWith("image/png");
    expect(copyImageSpy).toHaveBeenCalledWith(SAMPLE_PNG_DATA_URL, null);
    expect(toBlob).not.toHaveBeenCalled();
  });

  it("encodes PNG blob and writes ClipboardItem on Web when clipboard.write is available", async () => {
    vi.spyOn(api, "isTauriRuntime").mockReturnValue(false);
    const expectedBlob = new Blob([SAMPLE_PNG_BYTES], { type: "image/png" });
    const toBlob = vi.fn((cb: BlobCallback) => cb(expectedBlob));
    const write = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { write } });
    class FakeClipboardItem {
      items: Record<string, Blob>;
      constructor(items: Record<string, Blob>) {
        this.items = items;
      }
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    const canvas = { toBlob } as unknown as HTMLCanvasElement;

    const result = await copyCanvasPngToClipboard(canvas);

    expect(result).toBe("copied");
    expect(toBlob).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    const writtenItems = (
      write.mock.calls as unknown as [[FakeClipboardItem[]]]
    )[0][0];
    expect(writtenItems).toHaveLength(1);
    expect(writtenItems[0].items["image/png"]).toBe(expectedBlob);
  });

  it("returns unsupported without encoding when navigator.clipboard.write is unavailable", async () => {
    vi.spyOn(api, "isTauriRuntime").mockReturnValue(false);
    vi.stubGlobal("navigator", {});
    class FakeClipboardItem {
      items: Record<string, Blob>;
      constructor(items: Record<string, Blob>) {
        this.items = items;
      }
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    const toBlob = vi.fn();
    const toDataURL = vi.fn();
    const canvas = { toBlob, toDataURL } as unknown as HTMLCanvasElement;

    const result = await copyCanvasPngToClipboard(canvas);

    expect(result).toBe("unsupported");
    expect(toBlob).not.toHaveBeenCalled();
    expect(toDataURL).not.toHaveBeenCalled();
  });

  it("returns unsupported without encoding when ClipboardItem is unavailable", async () => {
    vi.spyOn(api, "isTauriRuntime").mockReturnValue(false);
    const write = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { write } });
    vi.stubGlobal("ClipboardItem", undefined);
    const toBlob = vi.fn();
    const toDataURL = vi.fn();
    const canvas = { toBlob, toDataURL } as unknown as HTMLCanvasElement;

    const result = await copyCanvasPngToClipboard(canvas);

    expect(result).toBe("unsupported");
    expect(toBlob).not.toHaveBeenCalled();
    expect(toDataURL).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("propagates custom encodeErrorMessage and clipboard write errors", async () => {
    vi.spyOn(api, "isTauriRuntime").mockReturnValue(false);
    const write = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { write } });
    class FakeClipboardItem {
      items: Record<string, Blob>;
      constructor(items: Record<string, Blob>) {
        this.items = items;
      }
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);

    const failingEncodeCanvas = {
      toBlob: (cb: BlobCallback) => cb(null),
    } as unknown as HTMLCanvasElement;
    await expect(
      copyCanvasPngToClipboard(failingEncodeCanvas, {
        encodeErrorMessage: "Failed to encode Article Info Card PNG blob",
      }),
    ).rejects.toThrow("Failed to encode Article Info Card PNG blob");

    const writeError = new Error("Clipboard permission denied");
    write.mockRejectedValueOnce(writeError);
    const okCanvas = {
      toBlob: (cb: BlobCallback) =>
        cb(new Blob([SAMPLE_PNG_BYTES], { type: "image/png" })),
    } as unknown as HTMLCanvasElement;
    await expect(copyCanvasPngToClipboard(okCanvas)).rejects.toThrow(
      "Clipboard permission denied",
    );
  });
});

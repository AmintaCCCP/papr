import { afterEach, describe, expect, it, vi } from "vitest";
import { canvasToPngBlob, canvasToPngBytes } from "./canvasExport";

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

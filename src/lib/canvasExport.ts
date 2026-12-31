import * as api from "../api";
import { base64ToBytes } from "./base64";

const DEFAULT_PNG_ENCODE_ERROR = "Failed to encode PNG image";

export interface CopyCanvasPngOptions {
  encodeErrorMessage?: string;
}

export type CopyCanvasPngResult = "copied" | "unsupported";

/** Convert a rendered canvas into a PNG `Blob`, with a `toDataURL` fallback for environments without `canvas.toBlob`. */
export function canvasToPngBlob(
  canvas: HTMLCanvasElement,
  errorMessage = DEFAULT_PNG_ENCODE_ERROR,
): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    if (typeof canvas.toBlob === "function") {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error(errorMessage));
      }, "image/png");
      return;
    }
    // Fallback for test environments without toBlob
    const dataUrl = canvas.toDataURL("image/png");
    const arr = base64ToBytes(dataUrl.split(",")[1] ?? "");
    resolve(new Blob([arr], { type: "image/png" }));
  });
}

/** Convert a rendered canvas into raw PNG bytes, falling back through `Response` and `toDataURL` when `blob.arrayBuffer` is unavailable. */
export async function canvasToPngBytes(
  canvas: HTMLCanvasElement,
  errorMessage?: string,
): Promise<Uint8Array> {
  const blob = await canvasToPngBlob(canvas, errorMessage);
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  if (typeof Response === "function") {
    return new Uint8Array(await new Response(blob).arrayBuffer());
  }
  const dataUrl = canvas.toDataURL("image/png");
  return base64ToBytes(dataUrl.split(",")[1] ?? "");
}

/**
 * Copy a rendered canvas as a PNG image to the clipboard across Tauri and Web runtimes.
 * On Web, checks clipboard capability before encoding the PNG blob to avoid wasted work.
 */
export async function copyCanvasPngToClipboard(
  canvas: HTMLCanvasElement,
  options?: CopyCanvasPngOptions,
): Promise<CopyCanvasPngResult> {
  if (api.isTauriRuntime()) {
    await api.copyImage(canvas.toDataURL("image/png"), null);
    return "copied";
  }
  if (
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.write === "function" &&
    typeof ClipboardItem !== "undefined"
  ) {
    const blob = await canvasToPngBlob(canvas, options?.encodeErrorMessage);
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    return "copied";
  }
  return "unsupported";
}

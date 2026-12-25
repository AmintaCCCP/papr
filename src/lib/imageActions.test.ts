// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  copyArticleImage,
  deriveImageFilename,
  isActionableImageUrl,
  isHttpImageUrl,
  resolveArticleImageUrl,
  saveArticleImage,
} from "./imageActions";

const h = vi.hoisted(() => ({
  copyImage: vi.fn(async () => {}),
  saveImage: vi.fn(async () => true),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    copyImage: h.copyImage,
    saveImage: h.saveImage,
  };
});

describe("imageActions helpers", () => {
  beforeEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    h.copyImage.mockReset().mockResolvedValue(undefined);
    h.saveImage.mockReset().mockResolvedValue(true);
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    vi.restoreAllMocks();
  });

  it("resolves relative, http(s), data:, and blob: image URLs safely", () => {
    expect(
      resolveArticleImageUrl(
        "/assets/chart.png",
        "https://blog.example.com/posts/1",
      ),
    ).toBe("https://blog.example.com/assets/chart.png");
    expect(resolveArticleImageUrl("data:image/png;base64,AAAA", null)).toBe(
      "data:image/png;base64,AAAA",
    );
    expect(
      resolveArticleImageUrl("blob:https://app.example.com/123", null),
    ).toBe("blob:https://app.example.com/123");
    expect(resolveArticleImageUrl("   ", "https://blog.example.com")).toBe("");
  });

  it("classifies actionable vs http(s) image URLs", () => {
    expect(isActionableImageUrl("https://cdn.example.com/a.png")).toBe(true);
    expect(isActionableImageUrl("data:image/webp;base64,AAAA")).toBe(true);
    expect(isActionableImageUrl("blob:https://example.com/uuid")).toBe(true);
    expect(isActionableImageUrl("javascript:alert(1)")).toBe(false);
    expect(isActionableImageUrl("data:text/html,<h1>hi</h1>")).toBe(false);

    expect(isHttpImageUrl("https://cdn.example.com/a.png")).toBe(true);
    expect(isHttpImageUrl("data:image/png;base64,AAAA")).toBe(false);
  });

  it("derives clean filenames from URL, MIME type, and alt text", () => {
    expect(
      deriveImageFilename(
        "https://cdn.example.com/img/Hero%20Shot.PNG?w=1200",
        "image/png",
        "Fallback",
      ),
    ).toBe("Hero Shot.png");
    expect(
      deriveImageFilename(
        "https://cdn.example.com/media/abc123?format=auto",
        "image/webp",
        null,
      ),
    ).toBe("abc123.webp");
    expect(
      deriveImageFilename(
        "data:image/jpeg;base64,AAAA",
        "image/jpeg",
        "Architecture: Overview / v2?",
      ),
    ).toBe("Architecture- Overview - v2.jpg");
    expect(
      deriveImageFilename("data:image/png;base64,AAAA", "image/png", null),
    ).toBe("image.png");
  });

  it("delegates copyArticleImage and saveArticleImage to Tauri commands on desktop", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    await copyArticleImage({
      url: "/pic.jpg",
      articleUrl: "https://example.com/post/1",
      referer: "https://origin.example.com/post/1",
    });
    expect(h.copyImage).toHaveBeenCalledWith(
      "https://example.com/pic.jpg",
      "https://origin.example.com/post/1",
    );

    h.saveImage.mockResolvedValueOnce(false);
    const saved = await saveArticleImage({
      url: "https://cdn.example.com/photo.webp",
      articleUrl: "https://example.com/post/1",
      alt: "Mountain View",
    });
    expect(saved).toBe(false);
    expect(h.saveImage).toHaveBeenCalledWith(
      "https://cdn.example.com/photo.webp",
      "https://example.com/post/1",
      "Mountain View",
    );
  });

  it("copies PNG blob via ClipboardItem in web fallback and maps errors clearly", async () => {
    const pngBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], {
      type: "image/png",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        blob: async () => pngBlob,
      })),
    );
    const write = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { write },
      configurable: true,
    });
    class FakeClipboardItem {
      data: Record<string, Blob>;
      constructor(data: Record<string, Blob>) {
        this.data = data;
      }
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);

    await copyArticleImage({
      url: "https://cdn.example.com/chart.png",
    });
    expect(write).toHaveBeenCalledTimes(1);

    // Permission denied maps to imageCopyPermissionDenied.
    write.mockRejectedValueOnce(new DOMException("Denied", "NotAllowedError"));
    await expect(
      copyArticleImage({ url: "https://cdn.example.com/chart.png" }),
    ).rejects.toMatchObject({ code: "imageCopyPermissionDenied" });

    // Unsupported Clipboard API maps to imageCopyUnsupported.
    Object.defineProperty(navigator, "clipboard", {
      value: {},
      configurable: true,
    });
    await expect(
      copyArticleImage({ url: "https://cdn.example.com/chart.png" }),
    ).rejects.toMatchObject({ code: "imageCopyUnsupported" });
  });

  it("triggers browser anchor download in web fallback for saveArticleImage", async () => {
    const pngBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], {
      type: "image/png",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        blob: async () => pngBlob,
      })),
    );
    const createObjectURL = vi.fn(() => "blob:http://localhost/download-1");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
    });
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    let downloadedName = "";
    const origAppend = document.body.appendChild.bind(document.body);
    vi.spyOn(document.body, "appendChild").mockImplementation((node) => {
      if (node instanceof HTMLAnchorElement) {
        downloadedName = node.download;
      }
      return origAppend(node);
    });

    const saved = await saveArticleImage({
      url: "https://cdn.example.com/assets/diagram?size=large",
      alt: "Diagram",
    });

    expect(saved).toBe(true);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(downloadedName).toBe("diagram.png");
  });

  it("falls back to canvas PNG rasterization on desktop when Rust returns imageDecodeFailed", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    h.copyImage
      .mockRejectedValueOnce({ code: "imageDecodeFailed" })
      .mockResolvedValueOnce(undefined);

    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      "data:image/png;base64,iVBORw0KGgo=",
    );

    const OrigImage = globalThis.Image;
    class FakeImage {
      crossOrigin = "";
      naturalWidth = 120;
      naturalHeight = 80;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", FakeImage);
    try {
      await copyArticleImage({
        url: "https://cdn.example.com/photo.avif",
        articleUrl: "https://example.com/post/1",
      });
      expect(h.copyImage).toHaveBeenCalledTimes(2);
      expect(h.copyImage).toHaveBeenNthCalledWith(
        2,
        "data:image/png;base64,iVBORw0KGgo=",
        "https://example.com/post/1",
      );
      expect(drawImage).toHaveBeenCalledTimes(1);
    } finally {
      vi.stubGlobal("Image", OrigImage);
    }
  });

  it("falls back to canvas PNG rasterization on desktop when Rust returns a non-SSRF network error", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    h.copyImage
      .mockRejectedValueOnce({
        code: "network",
        detail:
          "error sending request for url (https://cdn1.telesco.pe/file/v): connection refused",
      })
      .mockResolvedValueOnce(undefined);

    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      "data:image/png;base64,iVBORw0KGgo=",
    );

    const OrigImage = globalThis.Image;
    class FakeImage {
      crossOrigin = "";
      naturalWidth = 200;
      naturalHeight = 150;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", FakeImage);
    try {
      await copyArticleImage({
        url: "https://cdn1.telesco.pe/file/v123",
        displaySrc: "https://cdn1.telesco.pe/file/v123",
        articleUrl: "https://t.me/channel/42",
      });
      expect(h.copyImage).toHaveBeenCalledTimes(2);
      expect(h.copyImage).toHaveBeenNthCalledWith(
        2,
        "data:image/png;base64,iVBORw0KGgo=",
        "https://t.me/channel/42",
      );
      expect(drawImage).toHaveBeenCalledTimes(1);
    } finally {
      vi.stubGlobal("Image", OrigImage);
    }
  });

  it("preserves the original network error when canvas fallback also fails", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const originalErr = {
      code: "network",
      detail:
        "error sending request for url (https://cdn1.telesco.pe/file/v): proxy connection refused",
    };
    h.copyImage.mockRejectedValueOnce(originalErr);

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(
      () => {
        throw new DOMException(
          "Tainted canvases may not be exported.",
          "SecurityError",
        );
      },
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );

    const OrigImage = globalThis.Image;
    class FakeImage {
      crossOrigin = "";
      naturalWidth = 200;
      naturalHeight = 150;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", FakeImage);
    try {
      await expect(
        copyArticleImage({
          url: "https://cdn1.telesco.pe/file/v123",
          articleUrl: "https://t.me/channel/42",
        }),
      ).rejects.toBe(originalErr);
      expect(h.copyImage).toHaveBeenCalledTimes(1);
    } finally {
      vi.stubGlobal("Image", OrigImage);
    }
  });

  it("does not trigger canvas fallback for non-allowlisted error codes or non-AppError rejections", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext");

    const nonFallbackErrors: unknown[] = [
      { code: "badImageUrl", detail: "Private IP URL blocked" },
      { code: "blockedImageUrl", detail: "Blocked" },
      { code: "other", detail: "Private IP URL blocked" },
      { code: "imageTooLarge", detail: "too large" },
      { code: "imageCopyFailed", detail: "clipboard unavailable" },
      new Error("unexpected IPC error"),
    ];
    for (const err of nonFallbackErrors) {
      h.copyImage.mockRejectedValueOnce(err);
      await expect(
        copyArticleImage({
          url: "https://cdn.example.com/photo.png",
          articleUrl: "https://example.com/post/1",
        }),
      ).rejects.toBe(err);
    }

    expect(getContextSpy).not.toHaveBeenCalled();
    expect(h.copyImage).toHaveBeenCalledTimes(nonFallbackErrors.length);
  });

  it("validates displaySrc scheme before using it in WebView fallback", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    h.copyImage
      .mockRejectedValueOnce({ code: "network", detail: "timeout" })
      .mockResolvedValueOnce(undefined);

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      "data:image/png;base64,iVBORw0KGgo=",
    );

    const attemptedSrcs: string[] = [];
    const OrigImage = globalThis.Image;
    class FakeImage {
      crossOrigin = "";
      naturalWidth = 100;
      naturalHeight = 100;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(v: string) {
        attemptedSrcs.push(v);
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", FakeImage);
    try {
      await copyArticleImage({
        url: "https://cdn.example.com/photo.png",
        displaySrc: "javascript:alert(1)",
        articleUrl: "https://example.com/post/1",
      });
      expect(attemptedSrcs).toEqual(["https://cdn.example.com/photo.png"]);
    } finally {
      vi.stubGlobal("Image", OrigImage);
    }
  });

  it("uses credentials: omit and rejects non-image MIME or oversized blobs in web fallback", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const write = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { write },
      configurable: true,
    });
    class FakeClipboardItem {
      data: Record<string, Blob>;
      constructor(data: Record<string, Blob>) {
        this.data = data;
      }
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);

    // Non-image content-type / blob MIME rejected.
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
      blob: async () => new Blob(["<html>nope</html>"], { type: "text/html" }),
    });
    await expect(
      copyArticleImage({ url: "https://cdn.example.com/not-image" }),
    ).rejects.toMatchObject({ code: "badImageUrl" });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "https://cdn.example.com/not-image",
      { credentials: "omit" },
    );

    // Oversized content-length rejected before reading body.
    const blobSpy = vi.fn(
      async () => new Blob([new Uint8Array([0x89])], { type: "image/png" }),
    );
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({
        "content-type": "image/png",
        "content-length": String(26 * 1024 * 1024),
      }),
      blob: blobSpy,
    });
    await expect(
      copyArticleImage({ url: "https://cdn.example.com/huge.png" }),
    ).rejects.toMatchObject({ code: "imageTooLarge" });
    expect(blobSpy).not.toHaveBeenCalled();

    // Oversized blob rejected when content-length header is absent.
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "image/png" }),
      blob: async () =>
        ({ size: 26 * 1024 * 1024, type: "image/png" }) as unknown as Blob,
    });
    await expect(
      copyArticleImage({ url: "https://cdn.example.com/huge-chunked.png" }),
    ).rejects.toMatchObject({ code: "imageTooLarge" });
  });
});

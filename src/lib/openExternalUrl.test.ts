// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

const openUrlMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: openUrlMock,
}));

import { isSafeExternalUrl, openExternalUrl } from "./openExternalUrl";

describe("openExternalUrl", () => {
  afterEach(() => {
    openUrlMock.mockReset();
    vi.restoreAllMocks();
  });

  it("validates http and https URLs only", () => {
    expect(
      isSafeExternalUrl("https://huggingface.co/neuphonic/neutts-mini-1"),
    ).toBe(true);
    expect(isSafeExternalUrl("http://127.0.0.1:8080/mirror")).toBe(true);
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeExternalUrl("not a url")).toBe(false);
  });

  it("invokes @tauri-apps/plugin-opener openUrl for valid external URLs", async () => {
    openUrlMock.mockResolvedValueOnce(undefined);
    const url = "https://huggingface.co/neuphonic/neutts-mini-1";

    await openExternalUrl(url);

    expect(openUrlMock).toHaveBeenCalledTimes(1);
    expect(openUrlMock).toHaveBeenCalledWith(url);
  });

  it("falls back to window.open when Tauri openUrl rejects outside WebView", async () => {
    openUrlMock.mockRejectedValueOnce(new Error("tauri internals unavailable"));
    const windowOpenSpy = vi
      .spyOn(window, "open")
      .mockImplementation(() => null);
    const url = "https://huggingface.co/settings/tokens";

    await openExternalUrl(url);

    expect(openUrlMock).toHaveBeenCalledWith(url);
    expect(windowOpenSpy).toHaveBeenCalledWith(
      url,
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("ignores unsafe protocols", async () => {
    const windowOpenSpy = vi
      .spyOn(window, "open")
      .mockImplementation(() => null);

    await openExternalUrl("javascript:alert(1)");

    expect(openUrlMock).not.toHaveBeenCalled();
    expect(windowOpenSpy).not.toHaveBeenCalled();
  });
});

import { describe, expect, it } from "vitest";
import { isSafeExternalUrl, isSafeWebUrl } from "./safeUrl";

describe("isSafeWebUrl", () => {
  it("accepts http and https URLs", () => {
    expect(isSafeWebUrl("http://example.com/post")).toBe(true);
    expect(isSafeWebUrl("https://example.com/post?a=1#frag")).toBe(true);
    expect(isSafeWebUrl("HTTPS://EXAMPLE.COM/UPPER")).toBe(true);
    expect(isSafeWebUrl("  https://example.com/trimmed  ")).toBe(true);
  });

  it("rejects mailto, file, javascript, tauri, custom schemes, and invalid inputs", () => {
    for (const bad of [
      "mailto:user@example.com",
      "file:///etc/passwd",
      "file:///tmp/papr-scheme-canary",
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "tauri://localhost/index.html",
      "papr://article/42",
      "data:text/html,<script>alert(1)</script>",
      "custom-scheme://inert-marker/item",
      "/relative/path",
      "",
      "   ",
      null,
      undefined,
    ]) {
      expect(isSafeWebUrl(bad), `expected false for ${String(bad)}`).toBe(
        false,
      );
    }
  });
});

describe("isSafeExternalUrl", () => {
  it("accepts http, https, and mailto URLs", () => {
    expect(isSafeExternalUrl("http://example.com/post")).toBe(true);
    expect(isSafeExternalUrl("https://example.com/post")).toBe(true);
    expect(isSafeExternalUrl("mailto:user@example.com")).toBe(true);
    expect(isSafeExternalUrl("MAILTO:user@example.com?subject=hi")).toBe(true);
  });

  it("rejects file, javascript, tauri, papr, data, custom schemes, and invalid inputs", () => {
    for (const bad of [
      "file:///etc/passwd",
      "file:///tmp/papr-scheme-canary",
      "javascript:alert(1)",
      "tauri://localhost/index.html",
      "papr://article/42",
      "data:text/html,<script>alert(1)</script>",
      "custom-scheme://inert-marker/item",
      "/relative/path",
      "",
      "   ",
      null,
      undefined,
    ]) {
      expect(isSafeExternalUrl(bad), `expected false for ${String(bad)}`).toBe(
        false,
      );
    }
  });
});

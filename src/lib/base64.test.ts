import { describe, expect, it, vi } from "vitest";
import { base64ToBytes, bytesToBase64, decodeBase64ToBlobUrl } from "./base64";

describe("base64 utilities", () => {
  it("handles empty buffers and empty strings", () => {
    expect(bytesToBase64(new Uint8Array())).toBe("");
    expect(Array.from(base64ToBytes(""))).toEqual([]);
  });

  it("round-trips regular binary byte arrays", () => {
    const input = new Uint8Array([0, 1, 2, 127, 128, 254, 255, 65, 66, 67]);
    const encoded = bytesToBase64(input);
    expect(encoded).toBe("AAECf4D+/0FCQw==");
    expect(Array.from(base64ToBytes(encoded))).toEqual(Array.from(input));
  });

  it("round-trips buffers larger than the 0x8000 chunk size without stack overflow", () => {
    const size = 0x8000 * 3 + 17;
    const input = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) {
      input[i] = (i * 31 + 7) & 0xff;
    }
    const encoded = bytesToBase64(input);
    const decoded = base64ToBytes(encoded);
    expect(decoded.length).toBe(size);
    expect(decoded).toEqual(input);
  });

  it("creates a Blob URL with explicit MIME type and falls back to audio/mpeg when empty", () => {
    const payload = bytesToBase64(new Uint8Array([73, 68, 51, 4]));
    const capturedBlobs: Blob[] = [];
    const spy = vi.spyOn(URL, "createObjectURL").mockImplementation((obj) => {
      capturedBlobs.push(obj as Blob);
      return `blob:mock-${capturedBlobs.length}`;
    });

    try {
      const explicitUrl = decodeBase64ToBlobUrl(payload, "audio/wav");
      expect(explicitUrl).toBe("blob:mock-1");
      expect(capturedBlobs[0]?.type).toBe("audio/wav");
      expect(capturedBlobs[0]?.size).toBe(4);

      const fallbackUrl = decodeBase64ToBlobUrl(payload, "");
      expect(fallbackUrl).toBe("blob:mock-2");
      expect(capturedBlobs[1]?.type).toBe("audio/mpeg");
      expect(capturedBlobs[1]?.size).toBe(4);
    } finally {
      spy.mockRestore();
    }
  });

  it("throws on malformed base64 input", () => {
    expect(() => base64ToBytes("not-valid-base64!!!")).toThrow();
    expect(() => decodeBase64ToBlobUrl("!!!", "audio/mpeg")).toThrow();
  });
});

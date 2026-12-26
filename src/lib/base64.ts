/**
 * Base64-encode bytes in 32 KiB chunks. A one-shot `String.fromCharCode(...bytes)`
 * spreads the whole array as arguments and overflows the call stack on large
 * buffers; chunking keeps each spread safely bounded.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Decode a standard Base64 string into a newly allocated byte buffer. */
export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Decode a Base64 payload into a `Blob` and return an object URL.
 * Callers remain responsible for calling `URL.revokeObjectURL` when done.
 */
export function decodeBase64ToBlobUrl(
  base64: string,
  mimeType: string,
  fallbackMime = "audio/mpeg",
): string {
  const bytes = base64ToBytes(base64);
  const blob = new Blob([bytes], { type: mimeType || fallbackMime });
  return URL.createObjectURL(blob);
}

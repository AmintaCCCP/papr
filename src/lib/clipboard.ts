/** Copy plain text to the system clipboard, returning `true` on success and
 *  `false` when the Clipboard API is unavailable or rejects. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (
    !text ||
    typeof navigator === "undefined" ||
    typeof navigator.clipboard?.writeText !== "function"
  ) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

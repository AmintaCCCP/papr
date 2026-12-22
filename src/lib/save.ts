import { invoke } from "@tauri-apps/api/core";

export interface ExportPdfResult {
  status: "saved" | "cancelled" | "print";
  suggestedTitle: string;
}

/** Choose a destination in Rust and save UTF-8 text. Cancellation is not success. */
export function saveTextFile(
  content: string,
  defaultName: string,
  filterName: string,
  extensions: string[],
): Promise<boolean> {
  return invoke<boolean>("save_text_file", {
    content,
    defaultName,
    filterName,
    extensions,
  });
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x2000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/** Choose a destination in Rust and write binary bytes (e.g. a 2x PNG poster). */
export function saveBinaryFile(
  bytes: Uint8Array,
  defaultName: string,
  filterName: string,
  extensions: string[],
): Promise<boolean> {
  return invoke<boolean>("save_binary_file", {
    bytesBase64: bytesToBase64(bytes),
    defaultName,
    filterName,
    extensions,
  });
}

/** Convert and save a single article as standalone Markdown with YAML frontmatter. */
export function exportArticleMarkdown(
  articleId: number,
  useExtracted: boolean,
): Promise<boolean> {
  return invoke<boolean>("export_article_markdown", {
    articleId,
    useExtracted,
  });
}

/** Export the active A4 print document via native macOS WKWebView PDF or print sheet fallback. */
export function exportA4Pdf(defaultName: string): Promise<ExportPdfResult> {
  return invoke<ExportPdfResult>("export_a4_pdf", {
    defaultName,
  });
}

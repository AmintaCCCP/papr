// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api";
import i18n from "../i18n";
import type { ArticleInfoCardData } from "../lib/articleInfoCard";
import * as save from "../lib/save";
import { useUi } from "../store";
import { useToasts } from "../toast";
import ArticleInfoCardModal from "./ArticleInfoCardModal";

const SAMPLE_CARD: ArticleInfoCardData = {
  topMeta: "SYSTEMS LOG · RSS · ADA",
  title: "Zero-Copy ==Parsing== at 42ms",
  titleAccent: "Parsing",
  lead: "Eliminating intermediate heap allocations cuts p99 latency in half.",
  columns: [
    {
      index: "01",
      label: "Borrowed slices",
      body: "Tokens reference the original UTF-8 buffer directly without cloning.",
    },
    {
      index: "02",
      label: "Bounded memory",
      body: "Peak RSS stays flat across 50 MB feed payloads on constrained hardware.",
    },
    {
      index: "03",
      label: "Strict boundaries",
      body: "Only valid UTF-8 inputs qualify; legacy encodings require pre-decoding.",
    },
  ],
  metrics: [
    { label: "P99 LATENCY", value: "42ms" },
    { label: "HEAP ALLOCS", value: "-68%" },
    { label: "THROUGHPUT", value: "1.4 GB/s" },
    { label: "MAX INPUT", value: "50 MB" },
  ],
  specs: [
    { label: "SOURCE", value: "Systems Log" },
    { label: "RUNTIME", value: "Rust 1.85" },
  ],
  claim:
    "Zero-copy parsing halves tail latency without breaking strict safety.",
  closer: "Adopt borrowed views for ==read-heavy== ingestion pipelines.",
  sourceUrl: "https://example.com/zero-copy",
};

function mockCanvasApi() {
  const ctx = {
    save: vi.fn(),
    restore: vi.fn(),
    scale: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn((text: string) => ({ width: text.length * 8 })),
  } as unknown as CanvasRenderingContext2D;

  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
    cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }));
  });
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
    "data:image/png;base64,iVBORw0KGgo=",
  );
  return ctx;
}

describe("ArticleInfoCardModal", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useToasts.getState().clear();
    useUi.setState({ budgetBypassOnce: false });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  });

  it("auto-generates card, switches 1:1 / 3:4 / 5:2 aspects, edits fields live, toggles footer, and exports PNG & HTML", async () => {
    mockCanvasApi();
    const genSpy = vi
      .spyOn(api, "generateArticleInfoCard")
      .mockResolvedValue(SAMPLE_CARD);
    const clipboardWrite = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { write: clipboardWrite },
      configurable: true,
    });
    class FakeClipboardItem {
      items: Record<string, Blob>;
      constructor(items: Record<string, Blob>) {
        this.items = items;
      }
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);

    const saveBinSpy = vi.spyOn(save, "saveBinaryFile").mockResolvedValue(true);
    const saveTextSpy = vi.spyOn(save, "saveTextFile").mockResolvedValue(true);
    const onClose = vi.fn();

    render(
      <ArticleInfoCardModal
        articleId={42}
        articleTitle="Zero-Copy Parsing"
        sourceUrl="https://example.com/zero-copy"
        onClose={onClose}
      />,
    );

    // Single-column modal shell (never triggers .settings-window grid)
    const dialog = screen.getByRole("dialog", { name: "Article AI Info Card" });
    expect(dialog.classList.contains("aic-modal")).toBe(true);
    expect(dialog.classList.contains("settings-window")).toBe(false);

    await waitFor(() =>
      expect(
        screen.getByLabelText("Article AI Info Card live preview"),
      ).toBeTruthy(),
    );
    expect(genSpy).toHaveBeenCalledWith(42, null, false);

    const canvas = screen.getByLabelText(
      "Article AI Info Card live preview",
    ) as HTMLCanvasElement;
    // Default 1:1 @2x = 2400 x 2400
    expect(canvas.width).toBe(2400);
    expect(canvas.height).toBe(2400);

    // Switch to 3:4 @2x = 2400 x 3200
    fireEvent.click(screen.getByRole("button", { name: /3:4/ }));
    expect(canvas.width).toBe(2400);
    expect(canvas.height).toBe(3200);

    // Switch to 5:2 @2x = 3000 x 1200
    fireEvent.click(screen.getByRole("button", { name: /5:2/ }));
    expect(canvas.width).toBe(3000);
    expect(canvas.height).toBe(1200);

    // Open fine-tune editor and edit title + claim
    fireEvent.click(screen.getByRole("button", { name: "Fine-tune copy" }));
    const titleInput = screen.getByLabelText("Headline") as HTMLInputElement;
    fireEvent.change(titleInput, {
      target: { value: "Updated ==Zero-Copy== Title 🚀" },
    });
    expect(titleInput.value).toBe("Updated ==Zero-Copy== Title 🚀");

    // Toggle Papr attribution footer off
    const footerCheckbox = screen.getByLabelText(
      "Include Papr attribution footer",
    ) as HTMLInputElement;
    expect(footerCheckbox.checked).toBe(true);
    fireEvent.click(footerCheckbox);
    expect(footerCheckbox.checked).toBe(false);

    // Copy @2x PNG via web clipboard fallback
    fireEvent.click(screen.getByRole("button", { name: "Copy @2x PNG" }));
    await waitFor(() => expect(clipboardWrite).toHaveBeenCalledTimes(1));

    // Save @2x PNG via saveBinaryFile
    fireEvent.click(screen.getByRole("button", { name: "Save @2x PNG" }));
    await waitFor(() => expect(saveBinSpy).toHaveBeenCalledTimes(1));
    expect(saveBinSpy.mock.calls[0][1]).toMatch(/-5x2\.png$/);
    expect(saveBinSpy.mock.calls[0][3]).toEqual(["png"]);

    // Export standalone HTML via saveTextFile (emoji stripped, footer toggled off)
    fireEvent.click(screen.getByRole("button", { name: "Export HTML" }));
    await waitFor(() => expect(saveTextSpy).toHaveBeenCalledTimes(1));
    const [exportedHtml, htmlFilename, , exts] = saveTextSpy.mock.calls[0];
    expect(htmlFilename).toMatch(/-5x2\.html$/);
    expect(exts).toEqual(["html"]);
    expect(exportedHtml).toContain("<!DOCTYPE html>");
    expect(exportedHtml).toContain('data-show-brand-footer="false"');
    expect(exportedHtml).toContain("<svg");
    expect(exportedHtml).not.toContain("🚀");

    // Regenerate triggers another backend call
    fireEvent.click(screen.getByRole("button", { name: "Regenerate" }));
    await waitFor(() => expect(genSpy).toHaveBeenCalledTimes(2));

    // Escape closes the modal
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("uses native api.copyImage on Tauri desktop runtime when copying @2x PNG", async () => {
    mockCanvasApi();
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {},
      configurable: true,
    });
    vi.spyOn(api, "generateArticleInfoCard").mockResolvedValue(SAMPLE_CARD);
    const copyImageSpy = vi.spyOn(api, "copyImage").mockResolvedValue();

    render(
      <ArticleInfoCardModal
        articleId={42}
        articleTitle="Zero-Copy Parsing"
        sourceUrl="https://example.com/zero-copy"
        onClose={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(
        screen.getByLabelText("Article AI Info Card live preview"),
      ).toBeTruthy(),
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy @2x PNG" }));
    await waitFor(() =>
      expect(copyImageSpy).toHaveBeenCalledWith(
        "data:image/png;base64,iVBORw0KGgo=",
        null,
      ),
    );
  });

  it("handles aiBudgetExceeded with Allow once & retry and recovers cleanly", async () => {
    mockCanvasApi();
    const genSpy = vi
      .spyOn(api, "generateArticleInfoCard")
      .mockRejectedValueOnce({ code: "aiBudgetExceeded", detail: "$5 / $5" })
      .mockResolvedValueOnce(SAMPLE_CARD);

    render(
      <ArticleInfoCardModal
        articleId={42}
        articleTitle="Zero-Copy Parsing"
        sourceUrl="https://example.com/zero-copy"
        onClose={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Allow once & retry" }),
      ).toBeTruthy(),
    );
    expect(genSpy).toHaveBeenNthCalledWith(1, 42, null, false);

    fireEvent.click(screen.getByRole("button", { name: "Allow once & retry" }));

    await waitFor(() =>
      expect(
        screen.getByLabelText("Article AI Info Card live preview"),
      ).toBeTruthy(),
    );
    expect(genSpy).toHaveBeenNthCalledWith(2, 42, null, true);
  });
});

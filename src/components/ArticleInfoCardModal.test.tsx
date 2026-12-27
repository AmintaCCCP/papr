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
import { registerOverlayEscape } from "../lib/overlay";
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

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
    expect(genSpy).toHaveBeenCalledWith(
      42,
      null,
      false,
      expect.stringMatching(/^aic-/),
    );

    const canvas = screen.getByLabelText(
      "Article AI Info Card live preview",
    ) as HTMLCanvasElement;
    // Default 1:1 @2x = 2400 x 2400
    await waitFor(() => {
      expect(canvas.width).toBe(2400);
      expect(canvas.height).toBe(2400);
    });

    // Switch to 3:4 @2x = 2400 x 3200
    fireEvent.click(screen.getByRole("button", { name: /3:4/ }));
    await waitFor(() => {
      expect(canvas.width).toBe(2400);
      expect(canvas.height).toBe(3200);
    });

    // Switch to 5:2 @2x = 3000 x 1200
    fireEvent.click(screen.getByRole("button", { name: /5:2/ }));
    await waitFor(() => {
      expect(canvas.width).toBe(3000);
      expect(canvas.height).toBe(1200);
    });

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
    expect(genSpy).toHaveBeenNthCalledWith(
      1,
      42,
      null,
      false,
      expect.stringMatching(/^aic-/),
    );

    fireEvent.click(screen.getByRole("button", { name: "Allow once & retry" }));

    await waitFor(() =>
      expect(
        screen.getByLabelText("Article AI Info Card live preview"),
      ).toBeTruthy(),
    );
    expect(genSpy).toHaveBeenNthCalledWith(
      2,
      42,
      null,
      true,
      expect.stringMatching(/^aic-/),
    );
  });

  it("cancels in-flight generation on unmount and close, and ignores stale responses", async () => {
    mockCanvasApi();
    const pending = createDeferred<ArticleInfoCardData>();
    const genSpy = vi
      .spyOn(api, "generateArticleInfoCard")
      .mockReturnValue(pending.promise);
    const abortSpy = vi
      .spyOn(api, "aiChatAbort")
      .mockRejectedValue(new Error("already finished"));
    const onClose = vi.fn();

    const { unmount } = render(
      <ArticleInfoCardModal
        articleId={42}
        articleTitle="Zero-Copy Parsing"
        sourceUrl="https://example.com/zero-copy"
        onClose={onClose}
      />,
    );

    const runId = genSpy.mock.calls[0][3] as string;
    expect(runId).toMatch(/^aic-/);

    // Clicking close cancels immediately even before unmount, and abort error is swallowed
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(abortSpy).toHaveBeenCalledWith(runId);

    // Unmount does not double-abort the same run
    unmount();
    expect(abortSpy).toHaveBeenCalledTimes(1);

    // Resolving the stale promise after cancellation does not throw or warn
    pending.resolve(SAMPLE_CARD);
    await Promise.resolve();
  });

  it("cancels previous run and preserves edits when switching articleId vs updating sourceUrl", async () => {
    mockCanvasApi();
    const first = createDeferred<ArticleInfoCardData>();
    const second = createDeferred<ArticleInfoCardData>();
    const genSpy = vi
      .spyOn(api, "generateArticleInfoCard")
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const abortSpy = vi.spyOn(api, "aiChatAbort").mockResolvedValue();

    const { rerender } = render(
      <ArticleInfoCardModal
        articleId={10}
        articleTitle="First Article"
        sourceUrl="https://example.com/first"
        onClose={vi.fn()}
      />,
    );

    const firstRunId = genSpy.mock.calls[0][3] as string;

    // Switch articleId while first generation is still pending
    rerender(
      <ArticleInfoCardModal
        articleId={20}
        articleTitle="Second Article"
        sourceUrl="https://example.com/second"
        onClose={vi.fn()}
      />,
    );

    expect(abortSpy).toHaveBeenCalledWith(firstRunId);
    expect(genSpy).toHaveBeenCalledTimes(2);
    expect(genSpy.mock.calls[1][0]).toBe(20);

    // Resolve stale first response — must be ignored
    first.resolve({ ...SAMPLE_CARD, title: "STALE FIRST" });
    await waitFor(() =>
      expect(screen.queryByLabelText("Article AI Info Card live preview")).toBe(
        null,
      ),
    );

    // Resolve second response — displayed
    second.resolve({ ...SAMPLE_CARD, title: "Second Card" });
    await waitFor(() =>
      expect(
        screen.getByLabelText("Article AI Info Card live preview"),
      ).toBeTruthy(),
    );

    // Edit the title
    fireEvent.click(screen.getByRole("button", { name: "Fine-tune copy" }));
    const titleInput = screen.getByLabelText("Headline") as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "My Edited Title" } });

    // Background refresh updates sourceUrl for the same articleId -> no re-gen, no edit wipe
    rerender(
      <ArticleInfoCardModal
        articleId={20}
        articleTitle="Second Article"
        sourceUrl="https://example.com/second-updated"
        onClose={vi.fn()}
      />,
    );

    expect(genSpy).toHaveBeenCalledTimes(2);
    expect((screen.getByLabelText("Headline") as HTMLInputElement).value).toBe(
      "My Edited Title",
    );
  });

  it("cancels prior run on regenerate and shows busy state while exporting", async () => {
    mockCanvasApi();
    const savePending = createDeferred<boolean>();
    const regenPending = createDeferred<ArticleInfoCardData>();
    const genSpy = vi
      .spyOn(api, "generateArticleInfoCard")
      .mockResolvedValueOnce(SAMPLE_CARD)
      .mockReturnValueOnce(regenPending.promise);
    const abortSpy = vi.spyOn(api, "aiChatAbort").mockResolvedValue();
    vi.spyOn(save, "saveBinaryFile").mockReturnValue(savePending.promise);

    const { unmount } = render(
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

    const regenBtn = screen.getByRole("button", {
      name: "Regenerate",
    }) as HTMLButtonElement;
    const saveBtn = screen.getByRole("button", {
      name: "Save @2x PNG",
    }) as HTMLButtonElement;

    // Start export -> Regenerate must be disabled and aria-busy set
    fireEvent.click(saveBtn);
    await waitFor(() => expect(saveBtn.getAttribute("aria-busy")).toBe("true"));
    expect(regenBtn.disabled).toBe(true);

    savePending.resolve(true);
    await waitFor(() => expect(regenBtn.disabled).toBe(false));

    // Trigger regeneration while cardData already exists -> inline status + aria-busy
    fireEvent.click(regenBtn);
    await waitFor(() => expect(genSpy).toHaveBeenCalledTimes(2));
    expect(regenBtn.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByText("Synthesizing structured info card…")).toBeTruthy();

    // Unmount during regeneration cancels the second run
    const regenRunId = genSpy.mock.calls[1][3] as string;
    unmount();
    expect(abortSpy).toHaveBeenCalledWith(regenRunId);
  });

  it("handles export errors gracefully (null blob, copyImage, saveBinaryFile, saveTextFile)", async () => {
    mockCanvasApi();
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {},
      configurable: true,
    });
    vi.spyOn(api, "generateArticleInfoCard").mockResolvedValue(SAMPLE_CARD);
    vi.spyOn(api, "copyImage").mockRejectedValue(new Error("clipboard denied"));
    vi.spyOn(save, "saveBinaryFile").mockRejectedValue(new Error("disk full"));
    vi.spyOn(save, "saveTextFile").mockRejectedValue(new Error("html failed"));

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

    // copyImage rejection
    fireEvent.click(screen.getByRole("button", { name: "Copy @2x PNG" }));
    await waitFor(() =>
      expect(
        useToasts
          .getState()
          .toasts.some((t) => t.text.includes("clipboard denied")),
      ).toBe(true),
    );

    // saveBinaryFile rejection
    fireEvent.click(screen.getByRole("button", { name: "Save @2x PNG" }));
    await waitFor(() =>
      expect(
        useToasts.getState().toasts.some((t) => t.text.includes("disk full")),
      ).toBe(true),
    );

    // saveTextFile rejection
    fireEvent.click(screen.getByRole("button", { name: "Export HTML" }));
    await waitFor(() =>
      expect(
        useToasts.getState().toasts.some((t) => t.text.includes("html failed")),
      ).toBe(true),
    );

    // canvas.toBlob returning null (clear prior 3 protected toasts so the 4th is visible)
    useToasts.getState().clear();
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
      cb(null);
    });
    fireEvent.click(screen.getByRole("button", { name: "Save @2x PNG" }));
    await waitFor(() =>
      expect(
        useToasts
          .getState()
          .toasts.some((t) =>
            t.text.includes("Failed to encode Article Info Card"),
          ),
      ).toBe(true),
    );
  });

  it("falls back safely when raw.sourceUrl is unsafe and empties when both are invalid", async () => {
    mockCanvasApi();
    const saveTextSpy = vi.spyOn(save, "saveTextFile").mockResolvedValue(true);
    vi.spyOn(api, "generateArticleInfoCard")
      .mockResolvedValueOnce({
        ...SAMPLE_CARD,
        sourceUrl: "javascript:alert(1)",
      })
      .mockResolvedValueOnce({
        ...SAMPLE_CARD,
        sourceUrl: "data:text/html,<script>alert(1)</script>",
      });

    const { rerender } = render(
      <ArticleInfoCardModal
        articleId={1}
        articleTitle="Unsafe Raw URL"
        sourceUrl="https://example.com/safe-prop"
        onClose={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(
        screen.getByLabelText("Article AI Info Card live preview"),
      ).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Export HTML" }));
    await waitFor(() => expect(saveTextSpy).toHaveBeenCalledTimes(1));
    expect(saveTextSpy.mock.calls[0][0]).toContain(
      "https://example.com/safe-prop",
    );
    expect(saveTextSpy.mock.calls[0][0]).not.toContain("javascript:");

    // Both invalid -> sourceUrl emptied
    rerender(
      <ArticleInfoCardModal
        articleId={2}
        articleTitle="Both Unsafe"
        sourceUrl="javascript:void(0)"
        onClose={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect(
        screen.getByLabelText("Article AI Info Card live preview"),
      ).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Export HTML" }));
    await waitFor(() => expect(saveTextSpy).toHaveBeenCalledTimes(2));
    expect(saveTextSpy.mock.calls[1][0]).not.toContain("javascript:");
    expect(saveTextSpy.mock.calls[1][0]).not.toContain("data:text/html");
  });

  it("shows an error alert instead of crashing when canvas 2D context is unavailable", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.spyOn(api, "generateArticleInfoCard").mockResolvedValue(SAMPLE_CARD);

    render(
      <ArticleInfoCardModal
        articleId={42}
        articleTitle="No Canvas"
        sourceUrl="https://example.com/no-canvas"
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.getByRole("alert").textContent).toContain(
      "2D canvas context unavailable",
    );
  });

  it("slices long Unicode filenames without splitting surrogate pairs", async () => {
    mockCanvasApi();
    const saveTextSpy = vi.spyOn(save, "saveTextFile").mockResolvedValue(true);
    // U+20000 (𠀀) is a non-emoji UTF-16 surrogate pair sitting right at code point 60
    const titleWithBoundarySurrogate = `${"a".repeat(59)}𠀀tail`;
    vi.spyOn(api, "generateArticleInfoCard").mockResolvedValue({
      ...SAMPLE_CARD,
      title: titleWithBoundarySurrogate,
    });

    render(
      <ArticleInfoCardModal
        articleId={42}
        articleTitle={titleWithBoundarySurrogate}
        sourceUrl="https://example.com/unicode"
        onClose={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(
        screen.getByLabelText("Article AI Info Card live preview"),
      ).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Export HTML" }));
    await waitFor(() => expect(saveTextSpy).toHaveBeenCalledTimes(1));
    const filename = saveTextSpy.mock.calls[0][1];
    expect(filename).toBe(`${"a".repeat(59)}𠀀-1x1.html`);
    expect(filename).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("keeps Escape handler stable in LIFO stack when parent passes a new inline onClose", async () => {
    mockCanvasApi();
    vi.spyOn(api, "generateArticleInfoCard").mockResolvedValue(SAMPLE_CARD);
    const onClose1 = vi.fn();
    const onClose2 = vi.fn();
    const nestedEscape = vi.fn();

    const { rerender } = render(
      <ArticleInfoCardModal
        articleId={42}
        articleTitle="Zero-Copy Parsing"
        sourceUrl="https://example.com/zero-copy"
        onClose={onClose1}
      />,
    );

    await waitFor(() =>
      expect(
        screen.getByLabelText("Article AI Info Card live preview"),
      ).toBeTruthy(),
    );

    // Push a nested overlay on top of the modal's Escape handler
    const unregisterNested = registerOverlayEscape(nestedEscape);

    // Parent re-renders with a fresh inline onClose — modal must NOT re-push over nested overlay
    rerender(
      <ArticleInfoCardModal
        articleId={42}
        articleTitle="Zero-Copy Parsing"
        sourceUrl="https://example.com/zero-copy"
        onClose={onClose2}
      />,
    );

    fireEvent.keyDown(window, { key: "Escape" });
    expect(nestedEscape).toHaveBeenCalledTimes(1);
    expect(onClose1).not.toHaveBeenCalled();
    expect(onClose2).not.toHaveBeenCalled();

    // After nested overlay closes, Escape reaches the latest onClose ref
    unregisterNested();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose2).toHaveBeenCalledTimes(1);
  });

  it("exposes role=img, aria-label, and matching fallback text on the preview canvas", async () => {
    mockCanvasApi();
    vi.spyOn(api, "generateArticleInfoCard").mockResolvedValue(SAMPLE_CARD);

    render(
      <ArticleInfoCardModal
        articleId={42}
        articleTitle="Zero-Copy Parsing"
        sourceUrl="https://example.com/zero-copy"
        onClose={vi.fn()}
      />,
    );

    const canvas = await screen.findByRole("img", {
      name: "Article AI Info Card live preview",
    });
    expect(canvas.tagName).toBe("CANVAS");
    expect(canvas.textContent).toBe("Article AI Info Card live preview");
  });
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { useUi } from "../store";
import Lightbox, { type LightboxItem } from "./Lightbox";

const ITEMS: LightboxItem[] = [
  { src: "https://example.com/1.jpg", alt: "First photo" },
  { src: "https://example.com/2.jpg", alt: "Second photo" },
  { src: "https://example.com/3.jpg", alt: "Third photo" },
];

describe("Lightbox filmstrip & fullscreen", () => {
  const originalRequestFullscreen = HTMLElement.prototype.requestFullscreen;
  const originalExitFullscreen = document.exitFullscreen;
  const originalFullscreenElementDesc = Object.getOwnPropertyDescriptor(
    document,
    "fullscreenElement",
  );
  const originalFullscreenEnabledDesc = Object.getOwnPropertyDescriptor(
    document,
    "fullscreenEnabled",
  );
  const originalScrollIntoViewDesc = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "scrollIntoView",
  );

  let fullscreenEl: Element | null = null;
  let requestFullscreenMock: ReturnType<typeof vi.fn>;
  let exitFullscreenMock: ReturnType<typeof vi.fn>;

  const installFullscreenMock = (options?: {
    supported?: boolean;
    rejectRequest?: boolean;
    rejectExit?: boolean;
  }) => {
    const supported = options?.supported ?? true;
    fullscreenEl = null;

    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      get: () => fullscreenEl,
    });
    Object.defineProperty(document, "fullscreenEnabled", {
      configurable: true,
      get: () => supported,
    });

    requestFullscreenMock = vi.fn(function (this: Element) {
      if (options?.rejectRequest) {
        return Promise.reject(new Error("Fullscreen denied"));
      }
      fullscreenEl = this;
      document.dispatchEvent(new Event("fullscreenchange"));
      return Promise.resolve();
    });

    exitFullscreenMock = vi.fn(() => {
      if (options?.rejectExit) {
        return Promise.reject(new Error("Exit denied"));
      }
      fullscreenEl = null;
      document.dispatchEvent(new Event("fullscreenchange"));
      return Promise.resolve();
    });

    if (supported) {
      HTMLElement.prototype.requestFullscreen =
        requestFullscreenMock as unknown as () => Promise<void>;
      document.exitFullscreen =
        exitFullscreenMock as unknown as () => Promise<void>;
    } else {
      // @ts-expect-error testing unsupported fullscreen environment
      HTMLElement.prototype.requestFullscreen = undefined;
      // @ts-expect-error testing unsupported fullscreen environment
      document.exitFullscreen = undefined;
    }
  };

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useUi.getState().setPref({ characterShortcutsMode: "single" });
    document.documentElement.removeAttribute("data-reduce-motion");
    installFullscreenMock();
  });

  afterEach(() => {
    cleanup();
    HTMLElement.prototype.requestFullscreen = originalRequestFullscreen;
    document.exitFullscreen = originalExitFullscreen;
    if (originalFullscreenElementDesc) {
      Object.defineProperty(
        document,
        "fullscreenElement",
        originalFullscreenElementDesc,
      );
    } else {
      // @ts-expect-error restoring test-defined property
      delete document.fullscreenElement;
    }
    if (originalFullscreenEnabledDesc) {
      Object.defineProperty(
        document,
        "fullscreenEnabled",
        originalFullscreenEnabledDesc,
      );
    } else {
      // @ts-expect-error restoring test-defined property
      delete document.fullscreenEnabled;
    }
    if (originalScrollIntoViewDesc) {
      Object.defineProperty(
        HTMLElement.prototype,
        "scrollIntoView",
        originalScrollIntoViewDesc,
      );
    } else {
      // @ts-expect-error restoring test-defined property
      delete HTMLElement.prototype.scrollIntoView;
    }
  });

  it("renders multi-image filmstrip, jumps to clicked thumbnail, and resets zoom", () => {
    const onClose = vi.fn();
    const { container } = render(
      <Lightbox items={ITEMS} index={0} onClose={onClose} />,
    );

    const root = container.querySelector(".lightbox") as HTMLElement;
    expect(root.classList.contains("lightbox--with-filmstrip")).toBe(true);

    const thumbs = container.querySelectorAll<HTMLButtonElement>(
      ".lightbox-filmstrip .lightbox-thumb",
    );
    expect(thumbs).toHaveLength(3);
    expect(thumbs[0].getAttribute("aria-current")).toBe("true");
    expect(thumbs[1].getAttribute("aria-current")).toBeNull();

    const thumbImg = thumbs[0].querySelector("img") as HTMLImageElement;
    expect(thumbImg.getAttribute("loading")).toBe("lazy");
    expect(thumbImg.getAttribute("decoding")).toBe("async");

    // Zoom in first, then click thumbnail 3 to verify jump + zoom reset.
    const zoomInBtn = container.querySelector(
      `button[aria-label="${i18n.t("reader.lightboxZoomIn")}"]`,
    ) as HTMLButtonElement;
    fireEvent.click(zoomInBtn);
    expect(container.querySelector(".lightbox-ctrl-pct")?.textContent).toBe(
      "125%",
    );

    fireEvent.click(thumbs[2]);
    expect(onClose).not.toHaveBeenCalled();
    expect(thumbs[2].getAttribute("aria-current")).toBe("true");
    expect(
      (container.querySelector(".lightbox-img") as HTMLImageElement).src,
    ).toBe(ITEMS[2].src);
    expect(container.querySelector(".lightbox-ctrl-pct")?.textContent).toBe(
      "100%",
    );
    expect(container.querySelector(".lightbox-counter")?.textContent).toBe(
      "3 / 3",
    );
  });

  it("hides filmstrip and toggle button for a single image", () => {
    const { container } = render(
      <Lightbox items={[ITEMS[0]]} index={0} onClose={vi.fn()} />,
    );
    expect(container.querySelector(".lightbox-filmstrip")).toBeNull();
    expect(container.querySelector(".lightbox-filmstrip-toggle")).toBeNull();
    expect(
      container
        .querySelector(".lightbox")
        ?.classList.contains("lightbox--with-filmstrip"),
    ).toBe(false);
  });

  it("toggles filmstrip visibility and respects data-reduce-motion on auto-scroll", () => {
    const scrollIntoViewMock = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoViewMock;

    document.documentElement.setAttribute("data-reduce-motion", "true");
    const { container } = render(
      <Lightbox items={ITEMS} index={1} onClose={vi.fn()} />,
    );

    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      inline: "center",
      block: "nearest",
      behavior: "auto",
    });

    const toggleBtn = container.querySelector(
      ".lightbox-filmstrip-toggle",
    ) as HTMLButtonElement;
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector(".lightbox-filmstrip")).toBeNull();

    document.documentElement.removeAttribute("data-reduce-motion");
    scrollIntoViewMock.mockClear();
    fireEvent.click(toggleBtn);
    expect(container.querySelector(".lightbox-filmstrip")).not.toBeNull();
    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      inline: "center",
      block: "nearest",
      behavior: "smooth",
    });
  });

  it("scrolls filmstrip horizontally on wheel without zooming the main image", () => {
    const { container } = render(
      <Lightbox items={ITEMS} index={0} onClose={vi.fn()} />,
    );
    const filmstrip = container.querySelector(
      ".lightbox-filmstrip",
    ) as HTMLDivElement;
    const thumb = filmstrip.querySelector(
      ".lightbox-thumb",
    ) as HTMLButtonElement;
    filmstrip.scrollLeft = 0;

    const wheelEv = new WheelEvent("wheel", {
      deltaY: 120,
      bubbles: true,
      cancelable: true,
    });
    thumb.dispatchEvent(wheelEv);

    expect(wheelEv.defaultPrevented).toBe(true);
    expect(filmstrip.scrollLeft).toBe(120);
    expect(container.querySelector(".lightbox-ctrl-pct")?.textContent).toBe(
      "100%",
    );
  });

  it("toggles fullscreen via toolbar button and F key, and ignores modified/IME F", () => {
    const { container } = render(
      <Lightbox items={ITEMS} index={0} onClose={vi.fn()} />,
    );
    const fsBtn = container.querySelector(
      ".lightbox-fullscreen",
    ) as HTMLButtonElement;
    expect(fsBtn).not.toBeNull();
    expect(fsBtn.getAttribute("aria-pressed")).toBe("false");

    // Click toolbar button -> enter fullscreen
    fireEvent.click(fsBtn);
    expect(requestFullscreenMock).toHaveBeenCalledTimes(1);
    expect(fsBtn.getAttribute("aria-pressed")).toBe("true");

    // Modified F key and IME composing F key should be ignored
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    fireEvent.keyDown(window, { key: "F", metaKey: true });
    fireEvent.keyDown(window, { key: "f", altKey: true });
    fireEvent.keyDown(window, { key: "f", isComposing: true });
    expect(exitFullscreenMock).not.toHaveBeenCalled();

    // Plain F key -> exit fullscreen
    fireEvent.keyDown(window, { key: "f" });
    expect(exitFullscreenMock).toHaveBeenCalledTimes(1);
    expect(fsBtn.getAttribute("aria-pressed")).toBe("false");

    // Plain uppercase F -> enter fullscreen again
    fireEvent.keyDown(window, { key: "F" });
    expect(requestFullscreenMock).toHaveBeenCalledTimes(2);
    expect(fsBtn.getAttribute("aria-pressed")).toBe("true");
  });

  it("exits fullscreen on first Escape and closes lightbox on second Escape", () => {
    const onClose = vi.fn();
    const { container } = render(
      <Lightbox items={ITEMS} index={0} onClose={onClose} />,
    );
    const fsBtn = container.querySelector(
      ".lightbox-fullscreen",
    ) as HTMLButtonElement;

    fireEvent.click(fsBtn);
    expect(fullscreenEl).not.toBeNull();

    // First Escape exits fullscreen without closing the lightbox
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
      );
    });
    expect(exitFullscreenMock).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    // Second Escape closes the lightbox
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps fullscreen button synced with fullscreenchange when exitFullscreen rejects", async () => {
    installFullscreenMock({ supported: true, rejectExit: true });
    const onClose = vi.fn();
    const { container } = render(
      <Lightbox items={ITEMS} index={0} onClose={onClose} />,
    );
    const fsBtn = container.querySelector(
      ".lightbox-fullscreen",
    ) as HTMLButtonElement;

    fireEvent.click(fsBtn);
    expect(fullscreenEl).not.toBeNull();
    expect(fsBtn.getAttribute("aria-pressed")).toBe("true");

    // Escape attempts exitFullscreen(), which rejects without firing fullscreenchange.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
      );
    });
    await Promise.resolve();
    expect(exitFullscreenMock).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(fullscreenEl).not.toBeNull();
    expect(fsBtn.getAttribute("aria-pressed")).toBe("true");
  });

  it("exits fullscreen automatically on unmount if still active", () => {
    const { container, unmount } = render(
      <Lightbox items={ITEMS} index={0} onClose={vi.fn()} />,
    );
    const fsBtn = container.querySelector(
      ".lightbox-fullscreen",
    ) as HTMLButtonElement;

    fireEvent.click(fsBtn);
    expect(fullscreenEl).not.toBeNull();

    unmount();
    expect(exitFullscreenMock).toHaveBeenCalledTimes(1);
  });

  it("degrades silently when Fullscreen API is unavailable or rejected", async () => {
    installFullscreenMock({ supported: false });
    const first = render(
      <Lightbox items={ITEMS} index={0} onClose={vi.fn()} />,
    );
    expect(first.container.querySelector(".lightbox-fullscreen")).toBeNull();
    fireEvent.keyDown(window, { key: "f" });
    first.unmount();

    installFullscreenMock({ supported: true, rejectRequest: true });
    const second = render(
      <Lightbox items={ITEMS} index={0} onClose={vi.fn()} />,
    );
    const fsBtn = second.container.querySelector(
      ".lightbox-fullscreen",
    ) as HTMLButtonElement;
    expect(fsBtn).not.toBeNull();
    expect(() => fireEvent.click(fsBtn)).not.toThrow();
    await Promise.resolve();
    expect(fsBtn.getAttribute("aria-pressed")).toBe("false");
  });

  it("respects characterShortcutsMode (off, alt, single) while keeping navigation keys active", () => {
    const onClose = vi.fn();
    useUi.getState().setPref({ characterShortcutsMode: "off" });
    const { container } = render(
      <Lightbox items={ITEMS} index={0} onClose={onClose} />,
    );

    // Off mode: F, +, -, 0 (bare or Alt) must not trigger fullscreen or zoom
    fireEvent.keyDown(window, { key: "f" });
    fireEvent.keyDown(window, { key: "f", altKey: true });
    fireEvent.keyDown(window, { key: "+" });
    fireEvent.keyDown(window, { key: "+", altKey: true });
    fireEvent.keyDown(window, { key: "-" });
    fireEvent.keyDown(window, { key: "0" });
    expect(requestFullscreenMock).not.toHaveBeenCalled();
    expect(container.querySelector(".lightbox-ctrl-pct")?.textContent).toBe(
      "100%",
    );

    // Arrow navigation and Escape still work in off mode
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(container.querySelector(".lightbox-counter")?.textContent).toBe(
      "2 / 3",
    );
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(container.querySelector(".lightbox-counter")?.textContent).toBe(
      "1 / 3",
    );

    // Alt mode: bare keys ignored, Alt+key (including Alt+Shift++ / Alt+_) triggers
    act(() => {
      useUi.getState().setPref({ characterShortcutsMode: "alt" });
    });
    fireEvent.keyDown(window, { key: "f" });
    fireEvent.keyDown(window, { key: "+" });
    expect(requestFullscreenMock).not.toHaveBeenCalled();
    expect(container.querySelector(".lightbox-ctrl-pct")?.textContent).toBe(
      "100%",
    );

    fireEvent.keyDown(window, { key: "f", altKey: true });
    expect(requestFullscreenMock).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "+", altKey: true, shiftKey: true });
    expect(container.querySelector(".lightbox-ctrl-pct")?.textContent).toBe(
      "125%",
    );
    fireEvent.keyDown(window, { key: "_", altKey: true, shiftKey: true });
    expect(container.querySelector(".lightbox-ctrl-pct")?.textContent).toBe(
      "100%",
    );
    fireEvent.keyDown(window, { key: "=", altKey: true });
    expect(container.querySelector(".lightbox-ctrl-pct")?.textContent).toBe(
      "125%",
    );
    fireEvent.keyDown(window, { key: "0", altKey: true });
    expect(container.querySelector(".lightbox-ctrl-pct")?.textContent).toBe(
      "100%",
    );

    // Single mode must never hijack Ctrl/Meta browser zoom shortcuts
    act(() => {
      useUi.getState().setPref({ characterShortcutsMode: "single" });
    });
    const ctrlPlus = new KeyboardEvent("keydown", {
      key: "+",
      ctrlKey: true,
      cancelable: true,
    });
    window.dispatchEvent(ctrlPlus);
    expect(ctrlPlus.defaultPrevented).toBe(false);
    expect(container.querySelector(".lightbox-ctrl-pct")?.textContent).toBe(
      "100%",
    );

    const metaZero = new KeyboardEvent("keydown", {
      key: "0",
      metaKey: true,
      cancelable: true,
    });
    window.dispatchEvent(metaZero);
    expect(metaZero.defaultPrevented).toBe(false);
  });

  it("exposes polite live status on counter and keeps aria-label stable on fullscreen and filmstrip toggle buttons", () => {
    const { container } = render(
      <Lightbox items={ITEMS} index={0} onClose={vi.fn()} />,
    );

    const counter = container.querySelector(".lightbox-counter") as HTMLElement;
    expect(counter.getAttribute("role")).toBe("status");
    expect(counter.getAttribute("aria-live")).toBe("polite");
    expect(counter.getAttribute("aria-atomic")).toBe("true");

    const fsBtn = container.querySelector(
      ".lightbox-fullscreen",
    ) as HTMLButtonElement;
    const initialFsLabel = fsBtn.getAttribute("aria-label");
    expect(initialFsLabel).toBe("Fullscreen");
    expect(fsBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(fsBtn);
    expect(fsBtn.getAttribute("aria-pressed")).toBe("true");
    expect(fsBtn.getAttribute("aria-label")).toBe(initialFsLabel);

    const stripBtn = container.querySelector(
      ".lightbox-filmstrip-toggle",
    ) as HTMLButtonElement;
    const initialStripLabel = stripBtn.getAttribute("aria-label");
    expect(initialStripLabel).toBe("Thumbnail strip");
    expect(stripBtn.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(stripBtn);
    expect(stripBtn.getAttribute("aria-pressed")).toBe("false");
    expect(stripBtn.getAttribute("aria-label")).toBe(initialStripLabel);
  });
});

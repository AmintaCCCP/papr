// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { applyHighlights, clearHighlights } from "../lib/highlightDom";
import en from "../locales/en.json";
import ja from "../locales/ja.json";
import zh from "../locales/zh.json";
import { useUi } from "../store";
import ContextMenu from "./ContextMenu";
import HighlightLayer from "./HighlightLayer";
import Reader, {
  rewriteTcoLinkText,
  urlsMatchIgnoringTrailingSlash,
} from "./Reader";

const h = vi.hoisted(() => {
  if (
    typeof globalThis.localStorage === "undefined" ||
    typeof globalThis.localStorage?.getItem !== "function"
  ) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
        clear: () => store.clear(),
      },
    });
  }

  const baseArticle = {
    id: 10,
    feedId: 1,
    feedTitle: "Example Feed",
    sourceType: "rss" as const,
    title: "Context Menu Article",
    author: "Author",
    url: "https://example.com/article/",
    contentHtml:
      '<p>Hello world <a href="https://other.example.com/target">click target</a> and <a href="https://example.com/article">self link</a> and <img src="https://example.com/pic.png" alt="pic" /></p>',
    extractedHtml: null,
    imageUrl: null,
    publishedAt: null,
    isRead: true,
    isStarred: false,
    readLater: false,
    aiSummary: null,
    translatedHtml: null,
    translatedLang: null,
    translatedTitle: null,
    enclosures: [],
    tags: [],
    articleKind: "standard" as const,
    mergedSources: [],
  };

  return {
    article: { ...baseArticle },
    baseArticle,
  };
});

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getArticle: vi.fn(async () => h.article),
    listFeeds: vi.fn(async () => [
      {
        id: 1,
        feedUrl: "https://example.com/feed.xml",
        siteUrl: "https://example.com",
        title: "Example Feed",
        description: null,
        faviconUrl: null,
        folderId: null,
        sourceType: "rss" as const,
        lastFetchedAt: null,
        fetchError: null,
        unreadCount: 0,
        refreshIntervalMin: null,
        autoTranslate: false,
        openMode: "feed",
      },
    ]),
    getSetting: vi.fn(async () => null),
    getRuleActions: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    listHighlights: vi.fn(async () => []),
    getRelatedArticles: vi.fn(async () => []),
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));

Element.prototype.scrollIntoView ??= () => {};
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

function mockSelection(text: string | null) {
  let currentText = text;
  const fakeRange = {
    cloneRange: () => fakeRange,
    getBoundingClientRect: () => ({
      left: 10,
      top: 10,
      width: 50,
      height: 16,
      right: 60,
      bottom: 26,
      x: 10,
      y: 10,
      toJSON: () => ({}),
    }),
  } as unknown as Range;
  const sel = {
    get isCollapsed() {
      return !currentText;
    },
    toString: () => currentText ?? "",
    get rangeCount() {
      return currentText ? 1 : 0;
    },
    getRangeAt: () => fakeRange,
    addRange: vi.fn(),
    removeAllRanges: vi.fn(() => {
      currentText = null;
    }),
  } as unknown as Selection;
  return vi.spyOn(window, "getSelection").mockReturnValue(sel);
}

describe("ContextMenu selection preservation and keyboard navigation", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("does not steal focus on mount or restore focus on unmount when selection is active", () => {
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    const triggerFocusSpy = vi.spyOn(trigger, "focus");
    mockSelection("selected text");

    const onClose = vi.fn();
    const onFirst = vi.fn();
    const { unmount } = render(
      <ContextMenu
        x={10}
        y={20}
        onClose={onClose}
        items={[
          { label: "First item", onClick: onFirst },
          { label: "Second item", onClick: vi.fn() },
        ]}
      />,
    );

    const first = screen.getByRole("menuitem", { name: "First item" });
    expect(document.activeElement).toBe(trigger);
    expect(document.activeElement).not.toBe(first);

    // Clicking a menu item prevents default on mousedown so selection stays intact.
    const menu = screen.getByRole("menu");
    const mousedown = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    });
    menu.dispatchEvent(mousedown);
    expect(mousedown.defaultPrevented).toBe(true);

    unmount();
    expect(triggerFocusSpy).not.toHaveBeenCalled();
    trigger.remove();
  });

  it("focuses first item on mount and restores trigger focus on unmount when no selection exists", () => {
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    const triggerFocusSpy = vi.spyOn(trigger, "focus");
    mockSelection(null);

    const { unmount } = render(
      <ContextMenu
        x={10}
        y={20}
        onClose={vi.fn()}
        items={[{ label: "Only item", onClick: vi.fn() }]}
      />,
    );

    const item = screen.getByRole("menuitem", { name: "Only item" });
    expect(document.activeElement).toBe(item);

    unmount();
    expect(triggerFocusSpy).toHaveBeenCalledTimes(1);
    trigger.remove();
  });

  it("supports Arrow/Home/End/Enter via window keydown without stealing focus on open", () => {
    mockSelection("keep me");
    const onFirst = vi.fn();
    const onSecond = vi.fn();
    const onClose = vi.fn();

    render(
      <ContextMenu
        x={10}
        y={20}
        onClose={onClose}
        preserveSelection
        items={[
          { label: "Item A", onClick: onFirst },
          { label: "Item B", onClick: onSecond },
        ]}
      />,
    );

    const itemA = screen.getByRole("menuitem", { name: "Item A" });
    const itemB = screen.getByRole("menuitem", { name: "Item B" });
    expect(document.activeElement).toBe(document.body);

    // Enter while nothing in the menu is focused must not trigger any item.
    fireEvent.keyDown(window, { key: "Enter" });
    expect(onFirst).not.toHaveBeenCalled();
    expect(onSecond).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(document.activeElement).toBe(itemA);

    // Once focus is inside the menu, keyDown on the focused item moves once
    // (must not double-fire via window listener).
    fireEvent.keyDown(itemA, { key: "ArrowDown" });
    expect(document.activeElement).toBe(itemB);

    fireEvent.keyDown(itemB, { key: "Home" });
    expect(document.activeElement).toBe(itemA);

    fireEvent.keyDown(itemA, { key: "End" });
    expect(document.activeElement).toBe(itemB);

    fireEvent.keyDown(itemB, { key: "ArrowUp" });
    expect(document.activeElement).toBe(itemA);

    fireEvent.keyDown(itemA, { key: "Enter" });
    expect(onFirst).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ignores defaultPrevented and editable-input key events while a background menu is mounted", () => {
    mockSelection("keep me");
    render(
      <ContextMenu
        x={10}
        y={20}
        onClose={vi.fn()}
        preserveSelection
        items={[
          { label: "Item A", onClick: vi.fn() },
          { label: "Item B", onClick: vi.fn() },
        ]}
      />,
    );

    const externalInput = document.createElement("input");
    document.body.appendChild(externalInput);
    externalInput.focus();

    for (const key of ["ArrowDown", "Home", "End"]) {
      const ev = new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
      });
      externalInput.dispatchEvent(ev);
      expect(document.activeElement).toBe(externalInput);
    }

    externalInput.blur();
    const prevented = new KeyboardEvent("keydown", {
      key: "ArrowDown",
      bubbles: true,
      cancelable: true,
    });
    prevented.preventDefault();
    window.dispatchEvent(prevented);
    expect(document.activeElement).toBe(document.body);

    externalInput.remove();
  });

  it("lets only the topmost menu handle window keys when two are mounted", () => {
    mockSelection("keep me");
    render(
      <ContextMenu
        x={10}
        y={20}
        onClose={vi.fn()}
        preserveSelection
        items={[{ label: "Background item", onClick: vi.fn() }]}
      />,
    );
    render(
      <ContextMenu
        x={30}
        y={40}
        onClose={vi.fn()}
        preserveSelection
        items={[{ label: "Foreground item", onClick: vi.fn() }]}
      />,
    );

    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: "Foreground item" }),
    );
    expect(document.activeElement).not.toBe(
      screen.getByRole("menuitem", { name: "Background item" }),
    );
  });
});

describe("HighlightLayer right-click guard", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("ignores right-click mouseup so active selection is not disturbed", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const bodyEl = document.createElement("div");
    bodyEl.textContent = "Some selectable paragraph text";
    document.body.appendChild(bodyEl);
    const bodyRef = { current: bodyEl };
    const selSpy = mockSelection("selectable");

    render(
      <QueryClientProvider client={qc}>
        <HighlightLayer articleId={10} bodyRef={bodyRef} bodyVersion="v1" />
      </QueryClientProvider>,
    );

    await act(async () => {
      fireEvent.mouseUp(bodyEl, { button: 2 });
      await new Promise((r) => setTimeout(r, 15));
    });

    // Toolbar should NOT appear on right-click mouseup and selection was not queried.
    expect(screen.queryByRole("toolbar")).toBeNull();
    expect(selSpy).not.toHaveBeenCalled();
    bodyEl.remove();
  });
});

describe("Reader context menu deduplication, labels, and t.co safeguard", () => {
  beforeEach(async () => {
    h.article = { ...h.baseArticle };
    await i18n.changeLanguage("en");
    useUi.setState({ selectedArticleId: 10, aiOpen: false, aiChatOpen: false });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function renderReader() {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return render(
      <QueryClientProvider client={qc}>
        <Reader onToast={vi.fn()} />
      </QueryClientProvider>,
    );
  }

  it("snapshots the selection on right-mousedown without suppressing the contextmenu event", async () => {
    const { container } = renderReader();
    await waitFor(() =>
      expect(screen.getByText("Context Menu Article")).toBeTruthy(),
    );

    const scroller = container.querySelector(".reader-scroll")!;
    mockSelection("selected text");
    const rightDownSelected = new MouseEvent("mousedown", {
      button: 2,
      bubbles: true,
      cancelable: true,
    });
    scroller.dispatchEvent(rightDownSelected);
    // Default must stay un-prevented: in WKWebView preventDefault on
    // mousedown swallows the contextmenu event that opens the menu.
    expect(rightDownSelected.defaultPrevented).toBe(false);

    vi.restoreAllMocks();
    mockSelection(null);
    const rightDownCollapsed = new MouseEvent("mousedown", {
      button: 2,
      bubbles: true,
      cancelable: true,
    });
    scroller.dispatchEvent(rightDownCollapsed);
    expect(rightDownCollapsed.defaultPrevented).toBe(false);
  });

  it("restores collapsed selection from mousedown snapshot on contextmenu and marks right-clicked links active", async () => {
    const { container } = renderReader();
    await waitFor(() => expect(screen.getByText("click target")).toBeTruthy());

    const scroller = container.querySelector(".reader-scroll")!;
    mockSelection("saved phrase");

    // 1. Right-mousedown snapshots the selection.
    fireEvent.mouseDown(scroller, { button: 2 });

    // 2. Simulate WebKit clearing window.getSelection() before contextmenu fires.
    vi.restoreAllMocks();
    mockSelection(null);
    const collapsedSel = window.getSelection()!;
    const addRangeSpy = vi.spyOn(collapsedSel, "addRange");

    fireEvent.contextMenu(scroller, { clientX: 30, clientY: 40 });
    expect(addRangeSpy).toHaveBeenCalled();
    expect(
      screen.getByRole("menuitem", { name: "Copy selected text" }),
    ).toBeTruthy();

    // Dismiss menu after useDismiss attaches its listener on setTimeout(0).
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    // 3. Right-click a link with no active selection: link gets data-ctx-active="1"
    //    without adding a spurious "Copy selected text" item.
    vi.restoreAllMocks();
    mockSelection(null);
    const link = screen.getByText("click target").closest("a")!;
    fireEvent.contextMenu(link, { clientX: 50, clientY: 50 });

    expect(link.getAttribute("data-ctx-active")).toBe("1");
    expect(
      screen.queryByRole("menuitem", { name: "Copy selected text" }),
    ).toBeNull();
    expect(
      screen.getByRole("menuitem", { name: "Copy link address" }),
    ).toBeTruthy();

    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(link.getAttribute("data-ctx-active")).toBeNull();
  });

  it("shows distinct copy labels for selection, link, and article link across en and zh", async () => {
    const { container } = renderReader();
    await waitFor(() => expect(screen.getByText("click target")).toBeTruthy());

    mockSelection("some highlighted words");
    const link = screen.getByText("click target");
    fireEvent.contextMenu(link, { clientX: 50, clientY: 50 });

    const menuItems = screen
      .getAllByRole("menuitem")
      .map((el) => el.textContent);
    expect(menuItems).toContain("Copy selected text");
    expect(menuItems).toContain("Copy link address");
    expect(menuItems).toContain("Copy article link");

    // Verify zh labels are equally distinct.
    await act(async () => {
      await i18n.changeLanguage("zh");
    });
    const zhItems = screen.getAllByRole("menuitem").map((el) => el.textContent);
    expect(zhItems).toContain("复制选中文字");
    expect(zhItems).toContain("复制链接地址");
    expect(zhItems).toContain("复制文章链接");

    // Also verify image right-click label.
    const img = container.querySelector("img")!;
    fireEvent.contextMenu(img, { clientX: 60, clientY: 60 });
    expect(screen.getByRole("menuitem", { name: "复制图片地址" })).toBeTruthy();
  });

  it("omits duplicate selected-text copy when selection matches linkUrl (ignoring trailing slash/whitespace)", async () => {
    renderReader();
    await waitFor(() => expect(screen.getByText("click target")).toBeTruthy());

    mockSelection("  https://other.example.com/target/  ");
    fireEvent.contextMenu(screen.getByText("click target"));

    expect(
      screen.queryByRole("menuitem", { name: "Copy selected text" }),
    ).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Ask AI" })).toBeTruthy();
    expect(
      screen.getByRole("menuitem", { name: "Copy link address" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("menuitem", { name: "Copy article link" }),
    ).toBeTruthy();
  });

  it("omits Copy article link when clicked link matches article url (ignoring trailing slash)", async () => {
    renderReader();
    await waitFor(() => expect(screen.getByText("self link")).toBeTruthy());

    mockSelection(null);
    fireEvent.contextMenu(screen.getByText("self link"));

    expect(
      screen.getByRole("menuitem", { name: "Copy link address" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("menuitem", { name: "Copy article link" }),
    ).toBeNull();
  });

  it("renders a DOM selection overlay from activeRange rects while context menu is open and clears on close", async () => {
    const { container } = renderReader();
    await waitFor(() => expect(screen.getByText(/Hello world/)).toBeTruthy());

    const scroller = container.querySelector(".reader-scroll") as HTMLElement;
    expect(scroller).toBeTruthy();
    scroller.getBoundingClientRect = () =>
      ({
        left: 100,
        top: 50,
        right: 900,
        bottom: 850,
        width: 800,
        height: 800,
        x: 100,
        y: 50,
        toJSON: () => ({}),
      }) as DOMRect;
    Object.defineProperty(scroller, "scrollLeft", {
      configurable: true,
      value: 0,
    });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      value: 40,
    });

    const targetEl = screen.getByText(/Hello world/);
    mockSelection("Hello world");
    const range = window.getSelection()!.getRangeAt(0);
    range.getClientRects = () =>
      [
        {
          left: 120,
          top: 90,
          width: 80,
          height: 18,
          right: 200,
          bottom: 108,
          x: 120,
          y: 90,
          toJSON: () => ({}),
        },
      ] as unknown as DOMRectList;

    fireEvent.mouseDown(targetEl, { button: 2 });
    fireEvent.contextMenu(targetEl, { clientX: 130, clientY: 95 });

    const rects = container.querySelectorAll(".ctx-sel-overlay .ctx-sel-rect");
    expect(rects.length).toBe(1);
    const rectEl = rects[0] as HTMLElement;
    expect(rectEl.style.left).toBe("20px");
    expect(rectEl.style.top).toBe("80px");
    expect(rectEl.style.width).toBe("80px");
    expect(rectEl.style.height).toBe("18px");

    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(
        container.querySelectorAll(".ctx-sel-overlay .ctx-sel-rect").length,
      ).toBe(0),
    );
  });

  it("rewrites t.co visible link text to expanded href for already-stored tweets", async () => {
    const raw =
      '<p>Check <a href="https://example.com/deep/post?a=1&b=2">https://t.co/abc123</a> and <a href="http://example.org/x">http://t.co/xyz</a></p>';
    const rewritten = rewriteTcoLinkText(raw);
    expect(rewritten).toContain(
      ">https://example.com/deep/post?a=1&amp;b=2</a>",
    );
    expect(rewritten).toContain(">http://example.org/x</a>");

    // Leaves t.co hrefs and non-t.co link labels unchanged.
    const untouched =
      '<p><a href="https://t.co/stillshort">https://t.co/stillshort</a> <a href="https://example.com">Read article</a></p>';
    expect(rewriteTcoLinkText(untouched)).toBe(untouched);

    // Verify rendered Reader applies the safeguard immediately to stored X posts.
    h.article = {
      ...h.baseArticle,
      sourceType: "x" as unknown as "rss",
      contentHtml:
        '<p>Tweet link: <a href="https://openai.com/research">https://t.co/deadbeef</a></p>',
    };
    renderReader();
    await waitFor(() =>
      expect(screen.getByText("https://openai.com/research")).toBeTruthy(),
    );
    expect(screen.queryByText("https://t.co/deadbeef")).toBeNull();
  });

  it("urlsMatchIgnoringTrailingSlash normalizes whitespace and trailing slashes", () => {
    expect(
      urlsMatchIgnoringTrailingSlash(
        " https://example.com/a/ ",
        "https://example.com/a",
      ),
    ).toBe(true);
    expect(
      urlsMatchIgnoringTrailingSlash(
        "https://example.com/a",
        "https://example.com/b",
      ),
    ).toBe(false);
    expect(urlsMatchIgnoringTrailingSlash("", "https://example.com")).toBe(
      false,
    );
  });

  it("restores pre-right-click multi-word selection if WebKit collapses/replaces it before contextmenu", async () => {
    const { container } = renderReader();
    await waitFor(() => expect(screen.getByText("click target")).toBeTruthy());

    const scroller = container.querySelector(".reader-scroll")!;
    mockSelection("saved multi word");
    fireEvent.mouseDown(scroller, { button: 2 });

    // Simulate WebKit replacing the user's multi-word selection with a single
    // word under the cursor before contextmenu fires.
    vi.restoreAllMocks();
    mockSelection("word");
    const replacedSel = window.getSelection()!;
    const addRangeSpy = vi.spyOn(replacedSel, "addRange");

    fireEvent.contextMenu(scroller, { clientX: 30, clientY: 40 });
    expect(addRangeSpy).toHaveBeenCalled();
    expect(
      screen.getByRole("menuitem", { name: "Copy selected text" }),
    ).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Ask AI" })).toBeTruthy();

    // Simulate window mouseup landing on the newly mounted .ctx-menu (outside .reader-scroll)
    // followed by WebKit collapsing the selection via selectionchange while the menu is open.
    const menuEl = screen.getByRole("menu");
    vi.restoreAllMocks();
    mockSelection(null);
    const collapsedSel = window.getSelection()!;
    const restoreOnMouseUp = vi.spyOn(collapsedSel, "addRange");
    fireEvent.mouseUp(menuEl, { button: 2 });
    expect(restoreOnMouseUp).toHaveBeenCalled();

    fireEvent(document, new Event("selectionchange"));
    expect(restoreOnMouseUp.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("preserves selection on macOS Ctrl+Click and clears tracked selection on outside left-click", async () => {
    const { container } = renderReader();
    await waitFor(() => expect(screen.getByText("click target")).toBeTruthy());

    const scroller = container.querySelector(".reader-scroll")!;
    mockSelection("ctrl selected phrase");
    fireEvent.mouseDown(scroller, { button: 0, ctrlKey: true });

    vi.restoreAllMocks();
    mockSelection(null);
    fireEvent.contextMenu(scroller, { clientX: 25, clientY: 25 });
    expect(
      screen.getByRole("menuitem", { name: "Copy selected text" }),
    ).toBeTruthy();

    // Dismiss via left-click outside the menu: clears tracked selection so a
    // subsequent right-click without selection does not resurrect the old quote.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    fireEvent.mouseDown(document.body, { button: 0 });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    fireEvent.mouseDown(scroller, { button: 2 });
    fireEvent.contextMenu(scroller, { clientX: 25, clientY: 25 });
    expect(
      screen.queryByRole("menuitem", { name: "Copy selected text" }),
    ).toBeNull();
  });

  it("does not promote synthetic link selection into user Copy selected text on a second right-click", async () => {
    renderReader();
    await waitFor(() => expect(screen.getByText("click target")).toBeTruthy());

    // First right-click on a link creates synthetic link selection (no user selection).
    mockSelection(null);
    const link = screen.getByText("click target").closest("a")!;
    fireEvent.mouseDown(link, { button: 2 });
    fireEvent.contextMenu(link, { clientX: 50, clientY: 50 });
    expect(
      screen.queryByRole("menuitem", { name: "Copy selected text" }),
    ).toBeNull();
    expect(
      screen.getByRole("menuitem", { name: "Copy link address" }),
    ).toBeTruthy();

    // Suppose WebKit left the synthetic link range inside window.getSelection().
    // Right-clicking another link without closing first must clear the synthetic
    // selection rather than promoting it to "Copy selected text".
    mockSelection("click target");
    const selfLink = screen.getByText("self link").closest("a")!;
    fireEvent.mouseDown(selfLink, { button: 2 });
    fireEvent.contextMenu(selfLink, { clientX: 60, clientY: 60 });
    expect(
      screen.queryByRole("menuitem", { name: "Copy selected text" }),
    ).toBeNull();
    expect(selfLink.getAttribute("data-ctx-active")).toBe("1");
    expect(link.getAttribute("data-ctx-active")).toBeNull();
  });

  it("keeps reader locale keys identical across en, zh, and ja", () => {
    const ref = Object.keys(en.reader).sort();
    expect(Object.keys(zh.reader).sort()).toEqual(ref);
    expect(Object.keys(ja.reader).sort()).toEqual(ref);
  });

  it("re-anchors legacy highlights containing t.co text after rewriteTcoLinkText", () => {
    const originalHtml =
      '<p>See <a href="https://example.com/deep">https://t.co/abc123</a> and <a href="https://example.com/second">https://t.co/xyz789</a> for details.</p>';
    const rewrittenHtml = rewriteTcoLinkText(originalHtml);
    const root = document.createElement("div");
    root.innerHTML = rewrittenHtml;

    const orphans = applyHighlights(root, [
      {
        id: 1,
        articleId: 10,
        quote: "https://t.co/abc123",
        prefix: "See ",
        suffix: " and https://t.co/xyz789",
        textOffset: 4,
        color: "amber",
        note: "",
        createdAt: "2026-12-10T00:00:00Z",
      },
      {
        id: 2,
        articleId: 10,
        quote: "and https://t.co/xyz789 for",
        prefix: " ",
        suffix: " details.",
        textOffset: 24,
        color: "sage",
        note: "",
        createdAt: "2026-12-10T00:00:00Z",
      },
    ]);

    expect(orphans).toEqual([]);
    const marks1 = Array.from(root.querySelectorAll('mark[data-hl="1"]'));
    expect(marks1.map((m) => m.textContent).join("")).toBe(
      "https://example.com/deep",
    );
    const marks2 = Array.from(root.querySelectorAll('mark[data-hl="2"]'));
    expect(marks2.map((m) => m.textContent).join("")).toBe(
      "and https://example.com/second for",
    );
  });

  it("prefers legacy exact/context match over weak rewritten fallback and still anchors post-rewrite highlights", () => {
    const originalHtml =
      '<p><a href="https://long-site.test/selected">https://t.co/abc</a></p><p>selected</p>';
    const rewrittenHtml = rewriteTcoLinkText(originalHtml);

    const legacyRoot = document.createElement("div");
    legacyRoot.innerHTML = rewrittenHtml;
    const legacyOrphans = applyHighlights(legacyRoot, [
      {
        id: 1,
        articleId: 10,
        quote: "selected",
        prefix: "https://t.co/abc",
        suffix: "",
        textOffset: 16,
        color: "amber",
        note: "",
        createdAt: "2026-12-10T00:00:00Z",
      },
    ]);
    expect(legacyOrphans).toEqual([]);
    const legacyMark = legacyRoot.querySelector('mark[data-hl="1"]');
    expect(legacyMark?.textContent).toBe("selected");
    expect(legacyMark?.closest("a")).toBeNull();
    expect(legacyRoot.querySelector("a")?.textContent).toBe(
      "https://long-site.test/selected",
    );

    const postRoot = document.createElement("div");
    postRoot.innerHTML = rewrittenHtml;
    const postOrphans = applyHighlights(postRoot, [
      {
        id: 2,
        articleId: 10,
        quote: "selected",
        prefix: "https://long-site.test/",
        suffix: "selected",
        textOffset: 23,
        color: "sage",
        note: "",
        createdAt: "2026-12-10T00:00:00Z",
      },
    ]);
    expect(postOrphans).toEqual([]);
    const postMark = postRoot.querySelector('mark[data-hl="2"]');
    expect(postMark?.textContent).toBe("selected");
    expect(postMark?.closest("a")).not.toBeNull();
  });

  it("preserves multiple non-overlapping partial legacy highlights inside a rewritten t.co link", () => {
    const originalHtml =
      '<p><a href="https://example.com/article">https://t.co/abc</a> tail</p>';
    const root = document.createElement("div");
    root.innerHTML = rewriteTcoLinkText(originalHtml);

    const orphans = applyHighlights(root, [
      {
        id: 1,
        articleId: 10,
        quote: "t.co/",
        prefix: "https://",
        suffix: "abc tail",
        textOffset: 8,
        color: "amber",
        note: "",
        createdAt: "2026-12-10T00:00:00Z",
      },
      {
        id: 2,
        articleId: 10,
        quote: "abc",
        prefix: "https://t.co/",
        suffix: " tail",
        textOffset: 13,
        color: "sage",
        note: "",
        createdAt: "2026-12-10T00:00:00Z",
      },
    ]);

    expect(orphans).toEqual([]);
    expect(root.querySelector('mark[data-hl="1"]')?.textContent).toBe("t.co/");
    expect(root.querySelector('mark[data-hl="2"]')?.textContent).toBe("abc");

    clearHighlights(root);
    const anchor = root.querySelector("a");
    expect(anchor?.textContent).toBe("https://example.com/article");
    expect(anchor?.hasAttribute("data-expanded-text")).toBe(false);
  });
});

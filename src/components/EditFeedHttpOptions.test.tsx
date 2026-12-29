// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import {
  getEditFeedHttpStrings,
  resolveEditFeedHttpLocale,
} from "../lib/editFeedHttpI18n";
import type { Feed, FeedHttpFetchOptions } from "../types";
import EditFeedDialog from "./EditFeedDialog";

const RSS_FEED: Feed = {
  id: 101,
  title: "Example Engineering",
  feedUrl: "https://example.com/feed.xml",
  siteUrl: "https://example.com",
  description: null,
  faviconUrl: null,
  folderId: null,
  unreadCount: 3,
  fetchError: null,
  lastFetchedAt: null,
  refreshIntervalMin: null,
  sourceType: "rss",
  openMode: null,
  autoTranslate: false,
  httpFetchOptions: null,
};

const h = vi.hoisted(() => ({
  listFolders: vi.fn(async () => []),
  editFeedUrl: vi.fn(async (_id: number, _url: string) => RSS_FEED),
  moveFeed: vi.fn(async () => {}),
  setFeedAutoTranslate: vi.fn(async () => {}),
  setFeedOpenMode: vi.fn(async () => {}),
  setFeedViewMode: vi.fn(async () => {}),
  setFeedHttpFetchOptions: vi.fn(
    async (_id: number, _options: FeedHttpFetchOptions | null) => {},
  ),
  refreshAfterBulk: vi.fn(),
}));

vi.mock("../api", async () => {
  const actual = await vi.importActual<typeof import("../api")>("../api");
  return {
    ...actual,
    listFolders: h.listFolders,
    editFeedUrl: h.editFeedUrl,
    moveFeed: h.moveFeed,
    setFeedAutoTranslate: h.setFeedAutoTranslate,
    setFeedOpenMode: h.setFeedOpenMode,
    setFeedViewMode: h.setFeedViewMode,
    setFeedHttpFetchOptions: h.setFeedHttpFetchOptions,
  };
});

vi.mock("../hooks/articleActions", () => ({
  useArticleActions: () => ({
    refreshAfterBulk: h.refreshAfterBulk,
  }),
}));

function renderDialog(feed: Feed = RSS_FEED) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onToast = vi.fn();
  const onClose = vi.fn();
  const utils = render(
    <QueryClientProvider client={qc}>
      <EditFeedDialog feed={feed} onToast={onToast} onClose={onClose} />
    </QueryClientProvider>,
  );
  return { ...utils, onToast, onClose };
}

describe("editFeedHttpI18n", () => {
  it("resolves zh, en, and ja locales with complete trilingual strings", () => {
    expect(resolveEditFeedHttpLocale("zh-CN")).toBe("zh");
    expect(resolveEditFeedHttpLocale("zh")).toBe("zh");
    expect(resolveEditFeedHttpLocale("ja-JP")).toBe("ja");
    expect(resolveEditFeedHttpLocale("en-US")).toBe("en");
    expect(resolveEditFeedHttpLocale(undefined)).toBe("en");

    const zh = getEditFeedHttpStrings("zh-CN");
    const en = getEditFeedHttpStrings("en");
    const ja = getEditFeedHttpStrings("ja");

    expect(zh.panelTitle).toBe("高级抓取选项");
    expect(zh.summaryOverridden(3)).toBe("已覆写 3 项");
    expect(en.panelTitle).toBe("Advanced Fetch Options");
    expect(en.summaryOverridden(3)).toBe("3 overridden");
    expect(ja.panelTitle).toBe("高度な取得オプション");
    expect(ja.summaryOverridden(3)).toBe("3 件を上書き");
  });
});

describe("EditFeedDialog — Advanced HTTP Fetch Options", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage("en");
  });

  afterEach(() => {
    cleanup();
  });

  it("renders collapsed by default with Follow global summary and toggles open/closed", () => {
    const { getByRole, queryByLabelText } = renderDialog();
    const toggle = getByRole("button", { name: /Advanced Fetch Options/i });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("Follow global");
    expect(queryByLabelText("Custom User-Agent")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(queryByLabelText("Custom User-Agent")).not.toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(queryByLabelText("Custom User-Agent")).toBeNull();
  });

  it("hides the panel for non-HTTP feed source types", () => {
    const newsletterFeed: Feed = {
      ...RSS_FEED,
      id: 202,
      sourceType: "newsletter",
    };
    const { queryByRole } = renderDialog(newsletterFeed);
    expect(
      queryByRole("button", { name: /Advanced Fetch Options/i }),
    ).toBeNull();
  });

  it("supports adding/removing custom headers and validates empty header keys", async () => {
    const { getByRole, getByLabelText, queryByLabelText, getByText } =
      renderDialog();
    fireEvent.click(getByRole("button", { name: /Advanced Fetch Options/i }));

    fireEvent.click(getByRole("button", { name: "+ Add header" }));
    const keyInput = getByLabelText("Custom header 1 name") as HTMLInputElement;
    const valInput = getByLabelText(
      "Custom header 1 value",
    ) as HTMLInputElement;
    fireEvent.change(valInput, { target: { value: "Bearer secret" } });

    // Empty header key blocks save with an inline alert.
    fireEvent.click(getByRole("button", { name: i18n.t("common.save") }));
    expect(getByText("Custom header name cannot be empty")).not.toBeNull();
    expect(h.setFeedHttpFetchOptions).not.toHaveBeenCalled();

    // Filling a valid header name clears the error; deleting removes the row.
    fireEvent.change(keyInput, { target: { value: "Authorization" } });
    fireEvent.click(getByRole("button", { name: "Remove header" }));
    expect(queryByLabelText("Custom header 1 name")).toBeNull();
  });

  it("toggles Cookie visibility and validates custom proxy protocols", async () => {
    const { getByRole, getByLabelText, getByText } = renderDialog();
    fireEvent.click(getByRole("button", { name: /Advanced Fetch Options/i }));

    const cookieInput = getByLabelText("Cookie") as HTMLInputElement;
    expect(cookieInput.type).toBe("password");
    fireEvent.click(getByRole("button", { name: "Show Cookie" }));
    expect(cookieInput.type).toBe("text");
    fireEvent.click(getByRole("button", { name: "Hide Cookie" }));
    expect(cookieInput.type).toBe("password");

    // Switch proxy mode to Custom and enter an invalid protocol.
    fireEvent.click(getByRole("button", { name: "Custom proxy" }));
    const proxyInput = getByLabelText("Custom proxy URL") as HTMLInputElement;
    fireEvent.change(proxyInput, { target: { value: "ftp://127.0.0.1:21" } });
    fireEvent.click(getByRole("button", { name: i18n.t("common.save") }));
    expect(getByText(/Unsupported proxy protocol/i)).not.toBeNull();
    expect(h.setFeedHttpFetchOptions).not.toHaveBeenCalled();

    // Valid local socks5h proxy saves cleanly.
    fireEvent.change(proxyInput, {
      target: { value: "socks5h://127.0.0.1:1080" },
    });
    fireEvent.click(getByRole("button", { name: i18n.t("common.save") }));

    await waitFor(() => {
      expect(h.setFeedHttpFetchOptions).toHaveBeenCalledWith(101, {
        proxyMode: "custom",
        proxyUrl: "socks5h://127.0.0.1:1080",
        ignoreHttpCache: false,
      });
    });
  });

  it("hydrates saved HTTP fetch options on reopen and saves updated values", async () => {
    await i18n.changeLanguage("zh");
    const savedFeed: Feed = {
      ...RSS_FEED,
      httpFetchOptions: {
        userAgent: "PaprCustom/1.0",
        cookie: "sid=xyz",
        headers: [{ name: "Referer", value: "https://example.com/" }],
        proxyMode: "custom",
        proxyUrl: "http://127.0.0.1:7890",
        ignoreHttpCache: true,
      },
    };
    const { getByRole, getByLabelText } = renderDialog(savedFeed);
    const toggle = getByRole("button", { name: /高级抓取选项/ });
    expect(toggle.textContent).toContain("已覆写 5 项");

    fireEvent.click(toggle);
    expect(
      (getByLabelText("自定义 User-Agent") as HTMLInputElement).value,
    ).toBe("PaprCustom/1.0");
    expect((getByLabelText("Cookie") as HTMLInputElement).value).toBe(
      "sid=xyz",
    );
    expect(
      (getByLabelText("第 1 行请求头名称") as HTMLInputElement).value,
    ).toBe("Referer");
    expect((getByLabelText("自定义代理地址") as HTMLInputElement).value).toBe(
      "http://127.0.0.1:7890",
    );
    expect((getByLabelText("跳过 HTTP 缓存") as HTMLInputElement).checked).toBe(
      true,
    );

    // Switch proxy to Direct and save.
    fireEvent.click(getByRole("button", { name: "强制直连" }));
    fireEvent.click(getByRole("button", { name: i18n.t("common.save") }));

    await waitFor(() => {
      expect(h.setFeedHttpFetchOptions).toHaveBeenCalledWith(101, {
        userAgent: "PaprCustom/1.0",
        cookie: "sid=xyz",
        headers: [{ name: "Referer", value: "https://example.com/" }],
        proxyMode: "direct",
        ignoreHttpCache: true,
      });
    });
  });
});

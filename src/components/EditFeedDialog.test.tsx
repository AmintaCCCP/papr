// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import type {
  CustomScriptConfig,
  CustomScriptListResponse,
  CustomScriptPreviewResponse,
  Feed,
  HtmlPreviewResponse,
  HtmlSelectorRecipe,
} from "../types";
import EditFeedDialog from "./EditFeedDialog";

const SAVED_RECIPE: HtmlSelectorRecipe = {
  targetUrl: "https://notes.example.com/blog",
  itemSelector: "article.post",
  titleSelector: "h2 a",
  linkSelector: "h2 a",
  summarySelector: "p.excerpt",
  dateSelector: "time",
  imageSelector: null,
  linkAttr: null,
};

const HTML_FEED: Feed = {
  id: 42,
  title: "Quiet Engineering Notes",
  feedUrl: "https://notes.example.com/blog",
  siteUrl: "https://notes.example.com/blog",
  description: null,
  faviconUrl: null,
  folderId: null,
  unreadCount: 0,
  fetchError: "No items matched",
  lastFetchedAt: null,
  refreshIntervalMin: null,
  sourceType: "html_selector",
  openMode: null,
  autoTranslate: false,
};

const SCRIPT_FEED: Feed = {
  id: 77,
  title: "Local Hacker Script",
  feedUrl: "script://hn_digest.py",
  siteUrl: null,
  description: null,
  faviconUrl: null,
  folderId: null,
  unreadCount: 0,
  fetchError: "Script timed out",
  lastFetchedAt: null,
  refreshIntervalMin: null,
  sourceType: "custom_script",
  openMode: null,
  autoTranslate: false,
};

const SAVED_SCRIPT_CONFIG: CustomScriptConfig = {
  scriptName: "hn_digest.py",
  args: "--limit 10",
  timeoutSecs: 20,
};

const h = vi.hoisted(() => ({
  getHtmlSelectorRecipe: vi.fn(
    async (_feedId: number): Promise<HtmlSelectorRecipe> => SAVED_RECIPE,
  ),
  previewHtmlSelectorFeed: vi.fn(
    async (
      url: string,
      recipe: HtmlSelectorRecipe | null,
    ): Promise<HtmlPreviewResponse> => ({
      docUrl: url,
      pageTitle: "Quiet Engineering Notes",
      recipe: recipe ?? SAVED_RECIPE,
      suggestions: [],
      samples: [
        {
          title: "Repaired Post 1",
          url: "https://notes.example.com/posts/1",
          summary: "Now matching the updated DOM",
          publishedAt: "2026-04-05T00:00:00Z",
          imageUrl: null,
        },
      ],
      totalItems: 1,
    }),
  ),
  updateHtmlSelectorRecipe: vi.fn(
    async (_feedId: number, _recipe: HtmlSelectorRecipe): Promise<Feed> =>
      HTML_FEED,
  ),
  getCustomScriptConfig: vi.fn(
    async (_feedId: number): Promise<CustomScriptConfig> => SAVED_SCRIPT_CONFIG,
  ),
  listCustomScripts: vi.fn(
    async (): Promise<CustomScriptListResponse> => ({
      enabled: true,
      scriptsDir: "/tmp/papr/scripts",
      scripts: [
        { name: "hn_digest.py", extension: "py" },
        { name: "arxiv_feed.py", extension: "py" },
      ],
    }),
  ),
  previewCustomScriptFeed: vi.fn(
    async (
      _config: CustomScriptConfig,
    ): Promise<CustomScriptPreviewResponse> => ({
      feedTitle: "Local Hacker Script",
      siteUrl: "https://news.ycombinator.com",
      totalItems: 2,
      samples: [
        {
          title: "Script Sample 1",
          url: "https://example.com/1",
          summary: "First item",
          publishedAt: "2026-06-01T00:00:00Z",
        },
      ],
    }),
  ),
  updateCustomScriptConfig: vi.fn(
    async (_feedId: number, _config: CustomScriptConfig): Promise<Feed> =>
      SCRIPT_FEED,
  ),
  setFeedAutoTranslate: vi.fn(async (_feedId: number, _enabled: boolean) => {}),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getHtmlSelectorRecipe: h.getHtmlSelectorRecipe,
    previewHtmlSelectorFeed: h.previewHtmlSelectorFeed,
    updateHtmlSelectorRecipe: h.updateHtmlSelectorRecipe,
    getCustomScriptConfig: h.getCustomScriptConfig,
    listCustomScripts: h.listCustomScripts,
    previewCustomScriptFeed: h.previewCustomScriptFeed,
    updateCustomScriptConfig: h.updateCustomScriptConfig,
    setFeedAutoTranslate: h.setFeedAutoTranslate,
  };
});

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("EditFeedDialog for html_selector feeds", () => {
  it("loads saved selector recipe, previews edits, and saves updated recipe", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onToast = vi.fn();
    const onClose = vi.fn();

    const { getByLabelText, getByRole, getByText } = render(
      <QueryClientProvider client={qc}>
        <EditFeedDialog feed={HTML_FEED} onToast={onToast} onClose={onClose} />
      </QueryClientProvider>,
    );

    const itemInput = (await waitFor(() =>
      getByLabelText("Item selector"),
    )) as HTMLInputElement;
    await waitFor(() => {
      expect(itemInput.value).toBe("article.post");
    });

    fireEvent.change(itemInput, { target: { value: "section.entry" } });
    fireEvent.click(getByRole("button", { name: "Preview" }));

    await waitFor(() => {
      expect(h.previewHtmlSelectorFeed).toHaveBeenCalledWith(
        "https://notes.example.com/blog",
        expect.objectContaining({
          itemSelector: "section.entry",
          titleSelector: "h2 a",
        }),
      );
      expect(getByText("Repaired Post 1")).toBeTruthy();
    });

    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    fireEvent.click(getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(h.updateHtmlSelectorRecipe).toHaveBeenCalledWith(
        42,
        expect.objectContaining({
          targetUrl: "https://notes.example.com/blog",
          itemSelector: "section.entry",
          titleSelector: "h2 a",
        }),
      );
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ["feed-health"],
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });
});

describe("EditFeedDialog for custom_script feeds", () => {
  it("hydrates saved script config, previews edits, and saves updated config", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const onToast = vi.fn();
    const onClose = vi.fn();

    const { getByLabelText, getByRole, getByText, queryByText } = render(
      <QueryClientProvider client={qc}>
        <EditFeedDialog
          feed={SCRIPT_FEED}
          onToast={onToast}
          onClose={onClose}
        />
      </QueryClientProvider>,
    );

    const scriptSelect = (await waitFor(() =>
      getByLabelText("Script"),
    )) as HTMLSelectElement;
    await waitFor(() => {
      expect(scriptSelect.value).toBe("hn_digest.py");
    });

    // Does not show the locked URL hint for custom_script feeds.
    expect(queryByText(i18n.t("editFeed.urlHintLocked"))).toBeNull();

    const argsInput = getByLabelText("Arguments") as HTMLInputElement;
    const timeoutInput = getByLabelText(
      "Timeout (seconds)",
    ) as HTMLInputElement;
    expect(argsInput.value).toBe("--limit 10");
    expect(timeoutInput.value).toBe("20");

    fireEvent.change(scriptSelect, { target: { value: "arxiv_feed.py" } });
    fireEvent.change(argsInput, { target: { value: "--limit 25" } });
    fireEvent.change(timeoutInput, { target: { value: "45" } });

    fireEvent.click(getByRole("button", { name: /Test & Preview/i }));

    await waitFor(() => {
      expect(h.previewCustomScriptFeed).toHaveBeenCalledWith({
        scriptName: "arxiv_feed.py",
        args: "--limit 25",
        timeoutSecs: 45,
      });
      expect(getByText("Script Sample 1")).toBeTruthy();
    });

    fireEvent.click(getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(h.updateCustomScriptConfig).toHaveBeenCalledWith(77, {
        scriptName: "arxiv_feed.py",
        args: "--limit 25",
        timeoutSecs: 45,
      });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["feeds"] });
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ["feed-health"],
      });
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ["custom-script-config", 77],
      });
      expect(onToast).toHaveBeenCalledWith(i18n.t("editFeed.toastSaved"));
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it("preserves missing script names in the dropdown so users can inspect and fix them", async () => {
    h.listCustomScripts.mockResolvedValueOnce({
      enabled: true,
      scriptsDir: "/tmp/papr/scripts",
      scripts: [{ name: "arxiv_feed.py", extension: "py" }],
    });
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { getByLabelText } = render(
      <QueryClientProvider client={qc}>
        <EditFeedDialog
          feed={SCRIPT_FEED}
          onToast={vi.fn()}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const scriptSelect = (await waitFor(() =>
      getByLabelText("Script"),
    )) as HTMLSelectElement;
    await waitFor(() => {
      expect(scriptSelect.value).toBe("hn_digest.py");
    });
    const options = Array.from(scriptSelect.options).map((o) => o.value);
    expect(options).toContain("hn_digest.py");
    expect(options).toContain("arxiv_feed.py");
  });

  it("shows disabled warning banner and keeps auto-translate editable when custom scripts are disabled", async () => {
    h.listCustomScripts.mockResolvedValueOnce({
      enabled: false,
      scriptsDir: "/tmp/papr/scripts",
      scripts: [{ name: "hn_digest.py", extension: "py" }],
    });
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onClose = vi.fn();

    const { findByRole, getByLabelText, getByRole } = render(
      <QueryClientProvider client={qc}>
        <EditFeedDialog
          feed={SCRIPT_FEED}
          onToast={vi.fn()}
          onClose={onClose}
        />
      </QueryClientProvider>,
    );

    const banner = await findByRole("alert");
    expect(banner.textContent).toBe(i18n.t("editFeed.scriptDisabledBanner"));

    const testBtn = getByRole("button", {
      name: /Test & Preview/i,
    }) as HTMLButtonElement;
    expect(testBtn.disabled).toBe(true);

    // Auto-translate remains editable and saveable without touching script config.
    const autoTranslateToggle = getByLabelText(
      i18n.t("editFeed.autoTranslate"),
    ) as HTMLInputElement;
    fireEvent.click(autoTranslateToggle);
    fireEvent.click(getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(h.setFeedAutoTranslate).toHaveBeenCalledWith(77, true);
      expect(h.updateCustomScriptConfig).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it("copies the feed URL with one click and shows copied feedback and toast", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const rssFeed: Feed = {
      ...HTML_FEED,
      id: 88,
      title: "Daring Fireball",
      feedUrl: "https://daringfireball.net/feeds/main",
      sourceType: "rss",
      fetchError: null,
    };
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onToast = vi.fn();

    const { getByRole } = render(
      <QueryClientProvider client={qc}>
        <EditFeedDialog feed={rssFeed} onToast={onToast} onClose={vi.fn()} />
      </QueryClientProvider>,
    );

    const copyBtn = getByRole("button", {
      name: i18n.t("editFeed.copyUrl"),
    });
    fireEvent.click(copyBtn);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith(rssFeed.feedUrl);
      expect(onToast).toHaveBeenCalledWith(i18n.t("editFeed.toastUrlCopied"));
      expect(
        getByRole("button", { name: i18n.t("editFeed.urlCopied") }),
      ).toBeTruthy();
    });
  });

  it("shows fallback toast when copying the feed URL fails", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("denied");
    });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const rssFeed: Feed = {
      ...HTML_FEED,
      id: 89,
      feedUrl: "https://example.com/feed.xml",
      sourceType: "rss",
      fetchError: null,
    };
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onToast = vi.fn();

    const { getByRole } = render(
      <QueryClientProvider client={qc}>
        <EditFeedDialog feed={rssFeed} onToast={onToast} onClose={vi.fn()} />
      </QueryClientProvider>,
    );

    fireEvent.click(getByRole("button", { name: i18n.t("editFeed.copyUrl") }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(rssFeed.feedUrl);
      expect(onToast).toHaveBeenCalledWith(
        i18n.t("editFeed.toastUrlCopyFailed"),
      );
    });
  });

  it("copies targetUrl for html_selector feeds and disables copy when URL is empty", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onToast = vi.fn();

    const { getByLabelText, getByRole } = render(
      <QueryClientProvider client={qc}>
        <EditFeedDialog feed={HTML_FEED} onToast={onToast} onClose={vi.fn()} />
      </QueryClientProvider>,
    );

    const urlInput = (await waitFor(() =>
      getByLabelText(i18n.t("addFeed.htmlUrlLabel")),
    )) as HTMLInputElement;
    await waitFor(() => {
      expect(urlInput.value).toBe(SAVED_RECIPE.targetUrl);
    });

    const copyBtn = getByRole("button", {
      name: i18n.t("editFeed.copyUrl"),
    }) as HTMLButtonElement;
    expect(copyBtn.disabled).toBe(false);
    fireEvent.click(copyBtn);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(SAVED_RECIPE.targetUrl);
      expect(onToast).toHaveBeenCalledWith(i18n.t("editFeed.toastUrlCopied"));
    });

    cleanup();

    // When both input URL and feed.feedUrl are empty/whitespace, copy is disabled.
    const emptyFeed: Feed = {
      ...HTML_FEED,
      id: 90,
      feedUrl: "   ",
      sourceType: "rss",
      fetchError: null,
    };
    const qcEmpty = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const renderedEmpty = render(
      <QueryClientProvider client={qcEmpty}>
        <EditFeedDialog feed={emptyFeed} onToast={vi.fn()} onClose={vi.fn()} />
      </QueryClientProvider>,
    );
    const disabledBtn = renderedEmpty.getByRole("button", {
      name: i18n.t("editFeed.copyUrl"),
    }) as HTMLButtonElement;
    expect(disabledBtn.disabled).toBe(true);
  });

  it("announces empty script preview, empty HTML preview, and save errors with role=alert", async () => {
    // 1. Empty HTML preview + save error
    h.previewHtmlSelectorFeed.mockResolvedValueOnce({
      docUrl: HTML_FEED.feedUrl,
      pageTitle: "Empty Page",
      recipe: SAVED_RECIPE,
      suggestions: [],
      samples: [],
      totalItems: 0,
    });
    h.updateHtmlSelectorRecipe.mockRejectedValueOnce(
      new Error("Save recipe failed"),
    );

    const qcHtml = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const htmlView = render(
      <QueryClientProvider client={qcHtml}>
        <EditFeedDialog feed={HTML_FEED} onToast={vi.fn()} onClose={vi.fn()} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(
        (htmlView.getByLabelText("Item selector") as HTMLInputElement).value,
      ).toBe("article.post");
    });

    fireEvent.click(htmlView.getByRole("button", { name: "Preview" }));
    await waitFor(() => {
      const alerts = htmlView.getAllByRole("alert");
      expect(
        alerts.some((el) =>
          el.textContent?.includes(i18n.t("addFeed.htmlPreviewZero")),
        ),
      ).toBe(true);
    });

    fireEvent.change(htmlView.getByLabelText("Item selector"), {
      target: { value: "section.entry" },
    });
    fireEvent.click(htmlView.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      const alerts = htmlView.getAllByRole("alert");
      expect(
        alerts.some((el) => el.textContent?.includes("Save recipe failed")),
      ).toBe(true);
    });

    cleanup();

    // 2. Empty custom script preview
    h.previewCustomScriptFeed.mockResolvedValueOnce({
      feedTitle: "Local Hacker Script",
      siteUrl: null,
      totalItems: 0,
      samples: [],
    });

    const qcScript = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const scriptView = render(
      <QueryClientProvider client={qcScript}>
        <EditFeedDialog
          feed={SCRIPT_FEED}
          onToast={vi.fn()}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const testBtn = await waitFor(() =>
      scriptView.getByRole("button", {
        name: /Test & Preview/i,
      }),
    );
    await waitFor(() => {
      expect((testBtn as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(testBtn);

    await waitFor(() => {
      const alerts = scriptView.getAllByRole("alert");
      expect(
        alerts.some((el) =>
          el.textContent?.includes(i18n.t("addFeed.scriptPreviewEmpty")),
        ),
      ).toBe(true);
    });
  });
});

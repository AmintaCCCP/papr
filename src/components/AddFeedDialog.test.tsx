// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { flushVirtualizerTimers } from "../test/virtualizerTeardown";
import type {
  ClipUrlResult,
  CustomScriptConfig,
  CustomScriptListResponse,
  CustomScriptPreviewResponse,
  DiscoveryResult,
  Feed,
  Folder,
  HtmlPreviewResponse,
  HtmlSelectorRecipe,
  LocalDocImportItem,
  RsshubCatalog,
  RsshubRouteRow,
} from "../types";
import AddFeedDialog, { type AddSourceTab } from "./AddFeedDialog";
import CommandPalette from "./CommandPalette";
import Sidebar from "./Sidebar";

const SAMPLE_DIRECTORY: DiscoveryResult[] = [
  {
    title: "Daring Fireball",
    feedUrl: "https://daringfireball.net/feeds/main",
    siteUrl: "https://daringfireball.net",
    description: "Apple and technology commentary.",
    category: "Tech",
    fromDirectory: true,
  },
];

const SAMPLE_FOLDERS: Folder[] = [{ id: 7, name: "Tech", position: 0 }];

const SAMPLE_CATALOG: RsshubCatalog = {
  generatedAt: "2026-01-01T00:00:00Z",
  namespaces: {
    github: {
      name: "GitHub",
      url: "https://github.com",
      categories: ["programming"],
      heat: 900,
      routes: {
        "/github/trending/:since/:language?": {
          path: "trending/:since/:language?",
          name: "GitHub Trending",
          example: "/github/trending/daily/typescript",
          parameters: { since: "daily", language: "language" },
          features: {
            requireConfig: false,
            requirePuppeteer: false,
            antiCrawler: false,
            supportBT: false,
            supportPodcast: false,
            supportScihub: false,
          },
        },
        "/github/browser-only": {
          path: "browser-only",
          name: "Browser Route",
          example: "/github/browser-only",
          features: {
            requireConfig: false,
            requirePuppeteer: true,
            antiCrawler: false,
            supportBT: false,
            supportPodcast: false,
            supportScihub: false,
          },
        },
      },
    },
  },
};

const INSTALLED_ROWS: RsshubRouteRow[] = [
  {
    routePath: "/github/trending/:since/:language?",
    enabled: true,
    envJson: "{}",
    installedAt: "2026-12-10T00:00:00Z",
  },
];

const h = vi.hoisted(() => ({
  feeds: [] as Feed[],
  listFeeds: vi.fn(async () => h.feeds),
  listFolders: vi.fn(async () => SAMPLE_FOLDERS),
  smartCounts: vi.fn(async () => ({
    all: 0,
    unread: 0,
    starred: 0,
    readLater: 0,
    aiDedup: 0,
  })),
  listTags: vi.fn(async () => []),
  listTopics: vi.fn(async () => []),
  searchFeedDirectory: vi.fn(async () => SAMPLE_DIRECTORY),
  addFeed: vi.fn(async (url: string, folderId?: number | null) => {
    const feed: Feed = {
      id: h.feeds.length + 1,
      title: url.includes("daringfireball")
        ? "Daring Fireball"
        : "GitHub Trending",
      feedUrl: url,
      siteUrl: null,
      description: null,
      faviconUrl: null,
      folderId: folderId ?? null,
      unreadCount: 0,
      fetchError: null,
      lastFetchedAt: null,
      refreshIntervalMin: null,
      sourceType: "rss",
      openMode: null,
      autoTranslate: false,
    };
    h.feeds = [...h.feeds, feed];
    return feed;
  }),
  importOpml: vi.fn(async () => 4),
  rsshubMarketplaceCatalog: vi.fn(async () => SAMPLE_CATALOG),
  rsshubRoutesInstalled: vi.fn(async () => INSTALLED_ROWS),
  rsshubRouteInstall: vi.fn(async () => {}),
  rsshubRouteSetEnv: vi.fn(async () => {}),
  engineStatus: vi.fn(async () => ({
    installed: true,
    info: { flavor: "standard" },
  })),
  embeddingGetStatus: vi.fn(async () => null),
  searchArticlesHybrid: vi.fn(async () => []),
  previewHtmlSelectorFeed: vi.fn(
    async (
      url: string,
      recipe: HtmlSelectorRecipe | null,
    ): Promise<HtmlPreviewResponse> => ({
      docUrl: url,
      pageTitle: "Quiet Engineering Notes",
      recipe: recipe ?? {
        targetUrl: url,
        itemSelector: "article.post",
        titleSelector: "h2 a",
        linkSelector: "h2 a",
        summarySelector: "p.excerpt",
        dateSelector: "time",
        imageSelector: null,
        linkAttr: null,
      },
      suggestions: [
        {
          label: "article.post (6)",
          itemSelector: "article.post",
          titleSelector: "h2 a",
          linkSelector: "h2 a",
          summarySelector: "p.excerpt",
          dateSelector: "time",
          imageSelector: null,
          matchCount: 6,
        },
      ],
      samples: [
        {
          title: "Post 1",
          url: "https://notes.example.com/posts/1",
          summary: "First summary",
          publishedAt: "2026-04-01T00:00:00Z",
          imageUrl: null,
        },
        {
          title: "Post 2",
          url: "https://notes.example.com/posts/2",
          summary: "Second summary",
          publishedAt: "2026-04-02T00:00:00Z",
          imageUrl: null,
        },
      ],
      totalItems: 6,
    }),
  ),
  addHtmlSelectorFeed: vi.fn(
    async (
      title: string | null,
      recipe: HtmlSelectorRecipe,
      folderId?: number | null,
    ): Promise<Feed> => {
      const feed: Feed = {
        id: h.feeds.length + 1,
        title: title ?? "Quiet Engineering Notes",
        feedUrl: recipe.targetUrl,
        siteUrl: recipe.targetUrl,
        description: null,
        faviconUrl: null,
        folderId: folderId ?? null,
        unreadCount: 0,
        fetchError: null,
        lastFetchedAt: null,
        refreshIntervalMin: null,
        sourceType: "html_selector",
        openMode: null,
        autoTranslate: false,
      };
      h.feeds = [...h.feeds, feed];
      return feed;
    },
  ),
  customScriptsEnabled: false,
  listCustomScripts: vi.fn(
    async (): Promise<CustomScriptListResponse> => ({
      enabled: h.customScriptsEnabled,
      scriptsDir: "/tmp/papr/scripts",
      scripts: [
        { name: "portal.py", extension: "py" },
        { name: "digest.sh", extension: "sh" },
      ],
    }),
  ),
  setSetting: vi.fn(async (key: string, value: string) => {
    if (key === "custom_scripts_enabled") {
      h.customScriptsEnabled = value === "true";
    }
  }),
  previewCustomScriptFeed: vi.fn(
    async (
      _config: CustomScriptConfig,
    ): Promise<CustomScriptPreviewResponse> => ({
      feedTitle: "Internal Portal",
      siteUrl: "https://portal.internal",
      totalItems: 7,
      samples: [
        {
          title: "Portal Release 1",
          url: "https://portal.internal/1",
          summary: "First update",
          publishedAt: "2026-04-01",
        },
        {
          title: "Portal Release 2",
          url: "https://portal.internal/2",
          summary: "Second update",
          publishedAt: "2026-04-02",
        },
      ],
    }),
  ),
  addCustomScriptFeed: vi.fn(
    async (
      title: string | null,
      config: CustomScriptConfig,
      folderId?: number | null,
    ): Promise<Feed> => {
      const feed: Feed = {
        id: h.feeds.length + 1,
        title: title ?? config.scriptName,
        feedUrl: `custom-script://${config.scriptName}`,
        siteUrl: "https://portal.internal",
        description: null,
        faviconUrl: null,
        folderId: folderId ?? null,
        unreadCount: 2,
        fetchError: null,
        lastFetchedAt: "2026-04-02T00:00:00Z",
        refreshIntervalMin: null,
        sourceType: "custom_script",
        openMode: null,
        autoTranslate: false,
      };
      h.feeds = [...h.feeds, feed];
      return feed;
    },
  ),
  pickLocalDocuments: vi.fn<() => Promise<string[] | null>>(async () => null),
  importLocalDocuments: vi.fn<
    (paths: string[], folderId?: number | null) => Promise<LocalDocImportItem[]>
  >(async () => []),
  clipUrl: vi.fn<(url: string) => Promise<ClipUrlResult>>(async (url) => ({
    articleId: 42,
    title: "Clipped Essay",
    url,
    alreadyExisted: false,
    isFallbackBookmark: false,
  })),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listFeeds: h.listFeeds,
    listFolders: h.listFolders,
    smartCounts: h.smartCounts,
    listTags: h.listTags,
    listTopics: h.listTopics,
    searchFeedDirectory: h.searchFeedDirectory,
    addFeed: h.addFeed,
    importOpml: h.importOpml,
    rsshubMarketplaceCatalog: h.rsshubMarketplaceCatalog,
    rsshubRoutesInstalled: h.rsshubRoutesInstalled,
    rsshubRouteInstall: h.rsshubRouteInstall,
    rsshubRouteSetEnv: h.rsshubRouteSetEnv,
    engineStatus: h.engineStatus,
    embeddingGetStatus: h.embeddingGetStatus,
    searchArticlesHybrid: h.searchArticlesHybrid,
    previewHtmlSelectorFeed: h.previewHtmlSelectorFeed,
    addHtmlSelectorFeed: h.addHtmlSelectorFeed,
    listCustomScripts: h.listCustomScripts,
    setSetting: h.setSetting,
    previewCustomScriptFeed: h.previewCustomScriptFeed,
    addCustomScriptFeed: h.addCustomScriptFeed,
    pickLocalDocuments: h.pickLocalDocuments,
    importLocalDocuments: h.importLocalDocuments,
    clipUrl: h.clipUrl,
  };
});

let realGetBoundingClientRect: PropertyDescriptor | undefined;
let realOffsetHeight: PropertyDescriptor | undefined;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  h.feeds = [];
  h.customScriptsEnabled = false;
  vi.clearAllMocks();
  realGetBoundingClientRect = Object.getOwnPropertyDescriptor(
    window.HTMLElement.prototype,
    "getBoundingClientRect",
  );
  realOffsetHeight = Object.getOwnPropertyDescriptor(
    window.HTMLElement.prototype,
    "offsetHeight",
  );
  Object.defineProperty(window.HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get: () => 58,
  });
  Object.defineProperty(window.HTMLElement.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      width: 600,
      height: 500,
      top: 0,
      left: 0,
      bottom: 500,
      right: 600,
      x: 0,
      y: 0,
      toJSON: () => {},
    }),
  });
});

afterEach(async () => {
  if (realGetBoundingClientRect) {
    Object.defineProperty(
      window.HTMLElement.prototype,
      "getBoundingClientRect",
      realGetBoundingClientRect,
    );
  }
  if (realOffsetHeight) {
    Object.defineProperty(
      window.HTMLElement.prototype,
      "offsetHeight",
      realOffsetHeight,
    );
  }
  cleanup();
  await flushVirtualizerTimers();
});

const renderAddSource = (opts?: {
  initialTab?: AddSourceTab;
  initialUrl?: string;
  onClose?: () => void;
  onToast?: (m: string) => void;
  onOpenEngineSettings?: () => void;
}) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onClose = opts?.onClose ?? vi.fn();
  const onToast = opts?.onToast ?? vi.fn();
  const onOpenEngineSettings = opts?.onOpenEngineSettings ?? vi.fn();
  const res = render(
    <QueryClientProvider client={qc}>
      <AddFeedDialog
        onClose={onClose}
        onToast={onToast}
        initialTab={opts?.initialTab}
        initialUrl={opts?.initialUrl}
        onOpenEngineSettings={onOpenEngineSettings}
      />
    </QueryClientProvider>,
  );
  return { ...res, onClose, onToast, onOpenEngineSettings };
};

describe("Unified AddFeedDialog (Add Source modal)", () => {
  it("renders five source tabs and honors initialTab and initialUrl deep links", () => {
    const { getAllByRole, rerender } = renderAddSource({
      initialTab: "explore",
    });

    const tabs = getAllByRole("tab").slice(0, 5);
    expect(tabs.map((t) => t.textContent)).toEqual([
      "Feed / URL",
      "Explore",
      "RSSHub",
      "Newsletter",
      "Import",
    ]);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    rerender(
      <QueryClientProvider client={qc}>
        <AddFeedDialog
          onClose={() => {}}
          onToast={() => {}}
          initialTab="rsshub"
          initialUrl="https://example.com/rss.xml"
        />
      </QueryClientProvider>,
    );

    const updatedTabs = getAllByRole("tab").slice(0, 5);
    expect(updatedTabs[0].getAttribute("aria-selected")).toBe("true");
  });

  it("subscribes to a curated feed in Explore tab without closing the modal and marks it Subscribed", async () => {
    const { getByRole, onClose, onToast } = renderAddSource({
      initialTab: "explore",
    });

    const addBtn = await waitFor(() =>
      getByRole("button", { name: /Add — Daring Fireball/ }),
    );
    fireEvent.click(addBtn);

    await waitFor(() => {
      expect(h.addFeed).toHaveBeenCalledWith(
        "https://daringfireball.net/feeds/main",
        null,
      );
      expect(onToast).toHaveBeenCalledWith("Subscribed to Daring Fireball");
      expect(addBtn.textContent).toContain("Subscribed");
      expect((addBtn as HTMLButtonElement).disabled).toBe(true);
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("installs & subscribes to an RSSHub route, routes engine CTA to Settings Parsers, and scopes Escape to inner modals", async () => {
    const {
      container,
      getByRole,
      getByTitle,
      onClose,
      onToast,
      onOpenEngineSettings,
    } = renderAddSource({ initialTab: "rsshub" });

    await waitFor(() => {
      expect(container.querySelectorAll(".rsshub-row").length).toBe(2);
    });

    // Click first route (GitHub Trending) and install & subscribe
    const rows = container.querySelectorAll(".rsshub-row");
    fireEvent.click(rows[0]);
    const subBtn = getByRole("button", { name: /Install & subscribe/ });
    fireEvent.click(subBtn);

    await waitFor(() => {
      expect(h.rsshubRouteInstall).toHaveBeenCalledWith(
        "/github/trending/:since/:language?",
      );
      expect(h.addFeed).toHaveBeenCalledWith(
        "rsshub:///github/trending/daily/typescript",
        null,
      );
      expect(onToast).toHaveBeenCalledWith("Subscribed to GitHub Trending");
    });

    // Click requirePuppeteer route and trigger browser engine CTA
    fireEvent.click(rows[1]);
    const engineBtn = getByRole("button", {
      name: /Install the browser engine/,
    });
    fireEvent.click(engineBtn);
    expect(onOpenEngineSettings).toHaveBeenCalledTimes(1);

    // Switch to Installed sub-view, open EnvEditorModal, and verify Escape closes only inner modal
    const installedTab = getByRole("tab", { name: /Installed/ });
    fireEvent.click(installedTab);

    const editEnvBtn = await waitFor(() =>
      getByTitle("Edit environment variables"),
    );
    fireEvent.click(editEnvBtn);

    await waitFor(() => {
      expect(container.querySelector("#rsshub-env-title")).toBeTruthy();
    });

    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => {
      expect(container.querySelector("#rsshub-env-title")).toBeNull();
    });
    expect(onClose).not.toHaveBeenCalled();

    // Pressing Escape again now closes the outer Add Source modal
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("imports an OPML file from the Import tab, refreshes feeds, and shows toast", async () => {
    const { container, onToast, onClose } = renderAddSource({
      initialTab: "import",
    });

    const input = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    expect(input).toBeTruthy();

    const file = new File(
      ['<opml version="2.0"><body/></opml>'],
      "subscriptions.opml",
      { type: "text/xml" },
    );
    // jsdom File may not implement .text() in all environments; ensure it exists
    if (typeof file.text !== "function") {
      Object.defineProperty(file, "text", {
        value: async () => '<opml version="2.0"><body/></opml>',
      });
    }

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(h.importOpml).toHaveBeenCalledWith(
        '<opml version="2.0"><body/></opml>',
      );
      expect(onToast).toHaveBeenCalledWith("Imported 4 feeds from OPML");
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });
});

describe("Sidebar footer cleanup", () => {
  it("renders only Refresh and Settings in .sb-footer and keeps the Feeds header Add button", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onAddFeed = vi.fn();
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Sidebar
          onAddFeed={onAddFeed}
          onOpenSettings={() => {}}
          onSearchClick={() => {}}
          onEditFeed={() => {}}
          onRefresh={() => {}}
          refreshing={false}
          onToast={() => {}}
        />
      </QueryClientProvider>,
    );

    const footer = container.querySelector(".sb-footer");
    expect(footer).toBeTruthy();
    const footerButtons = Array.from(footer?.querySelectorAll("button") ?? []);
    expect(footerButtons.map((b) => b.getAttribute("aria-label"))).toEqual([
      i18n.t("sidebar.refreshAll"),
      i18n.t("ai.title"),
      i18n.t("sidebar.settings"),
    ]);

    const addButtons = container.querySelectorAll(
      'button[aria-label="Add feed"]',
    );
    expect(addButtons.length).toBe(1);
    fireEvent.click(addButtons[0]);
    expect(onAddFeed).toHaveBeenCalledTimes(1);
  });
});

describe("CommandPalette discovery actions", () => {
  it("lists Add Feed, Explore Feeds, RSSHub Marketplace, and OPML actions", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onAction = vi.fn();
    const { getByText } = render(
      <QueryClientProvider client={qc}>
        <CommandPalette
          open
          onClose={() => {}}
          onAction={onAction}
          onNavigateFeed={() => {}}
          onNavigateArticle={() => {}}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(getByText("Add feed…"));
    fireEvent.click(getByText("Explore feeds…"));
    fireEvent.click(getByText("RSSHub marketplace…"));
    fireEvent.click(getByText("OPML import / export"));

    expect(onAction.mock.calls.map((c) => c[0])).toEqual([
      "add-feed",
      "explore-feeds",
      "rsshub-marketplace",
      "opml",
    ]);
  });
});

describe("Web Page (HTML selector) builder in AddFeedDialog", () => {
  it("offers one-click Build HTML feed fallback on noFeedFound, previews auto-suggested selectors, and subscribes", async () => {
    h.addFeed.mockRejectedValueOnce({ code: "noFeedFound" });

    const { getByLabelText, getByRole, getByText, onClose, onToast } =
      renderAddSource({ initialTab: "feed" });

    const urlInput = getByLabelText("Feed or site URL");
    fireEvent.change(urlInput, {
      target: { value: "https://notes.example.com/blog" },
    });
    fireEvent.click(getByRole("button", { name: "Subscribe" }));

    const fallbackBtn = await waitFor(() =>
      getByRole("button", { name: "Build HTML feed" }),
    );
    fireEvent.click(fallbackBtn);

    await waitFor(() => {
      expect(h.previewHtmlSelectorFeed).toHaveBeenCalledWith(
        "https://notes.example.com/blog",
        null,
      );
      expect(getByText("Post 1")).toBeTruthy();
      expect(getByText("Post 2")).toBeTruthy();
    });

    const subscribeBtn = getByRole("button", {
      name: "Subscribe",
    }) as HTMLButtonElement;
    expect(subscribeBtn.disabled).toBe(false);
    fireEvent.click(subscribeBtn);

    await waitFor(() => {
      expect(h.addHtmlSelectorFeed).toHaveBeenCalledWith(
        "Quiet Engineering Notes",
        expect.objectContaining({
          targetUrl: "https://notes.example.com/blog",
          itemSelector: "article.post",
          titleSelector: "h2 a",
        }),
        null,
      );
      expect(onToast).toHaveBeenCalledWith(
        "Subscribed to Quiet Engineering Notes",
      );
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it("blocks Subscribe on zero matches or invalid selector until refreshed with valid matches", async () => {
    h.previewHtmlSelectorFeed.mockResolvedValueOnce({
      docUrl: "https://notes.example.com/blog",
      pageTitle: "Quiet Engineering Notes",
      recipe: {
        targetUrl: "https://notes.example.com/blog",
        itemSelector: ".missing",
        titleSelector: "h2",
        linkSelector: null,
        summarySelector: null,
        dateSelector: null,
        imageSelector: null,
        linkAttr: null,
      },
      suggestions: [],
      samples: [],
      totalItems: 0,
    });

    const { getByLabelText, getByRole, getByText } = renderAddSource({
      initialTab: "webpage",
    });

    fireEvent.change(getByLabelText("Web page URL"), {
      target: { value: "https://notes.example.com/blog" },
    });
    fireEvent.click(getByRole("button", { name: "Load page" }));

    await waitFor(() => {
      expect(
        getByText(
          "No items matched these selectors — adjust the item or title selector and refresh preview.",
        ),
      ).toBeTruthy();
    });

    const subscribeBtn = getByRole("button", {
      name: "Subscribe",
    }) as HTMLButtonElement;
    expect(subscribeBtn.disabled).toBe(true);

    // Fix selector and refresh preview (default mock returns 2 items)
    fireEvent.change(getByLabelText("Item selector"), {
      target: { value: "article.post" },
    });
    fireEvent.change(getByLabelText("Title selector"), {
      target: { value: "h2 a" },
    });
    fireEvent.click(getByRole("button", { name: "Refresh preview" }));

    await waitFor(() => {
      expect(getByText("Post 1")).toBeTruthy();
      expect(subscribeBtn.disabled).toBe(false);
    });
  });

  it("shows opt-in warning when custom scripts are disabled, then lets user enable, preview, and subscribe", async () => {
    const onClose = vi.fn();
    const onToast = vi.fn();
    const { getByRole, getByText } = renderAddSource({
      initialTab: "script",
      onClose,
      onToast,
    });

    await waitFor(() => {
      expect(getByText("Custom scripts are disabled")).toBeTruthy();
    });

    const subscribeBtn = getByRole("button", {
      name: "Subscribe",
    }) as HTMLButtonElement;
    expect(subscribeBtn.disabled).toBe(true);

    // Opt in to custom scripts
    fireEvent.click(getByRole("button", { name: "Enable Custom Scripts" }));
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith(
        "custom_scripts_enabled",
        "true",
      );
      expect(getByRole("button", { name: "Test & Preview" })).toBeTruthy();
    });

    // Run Test & Preview on the auto-selected first script (portal.py)
    fireEvent.click(getByRole("button", { name: "Test & Preview" }));
    await waitFor(() => {
      expect(h.previewCustomScriptFeed).toHaveBeenCalledWith({
        scriptName: "portal.py",
        args: null,
        timeoutSecs: 30,
      });
      expect(getByText("Portal Release 1")).toBeTruthy();
      expect(getByText("Portal Release 2")).toBeTruthy();
    });

    // Subscribe to the custom script feed
    expect(subscribeBtn.disabled).toBe(false);
    fireEvent.click(subscribeBtn);
    await waitFor(() => {
      expect(h.addCustomScriptFeed).toHaveBeenCalledWith(
        "Internal Portal",
        {
          scriptName: "portal.py",
          args: null,
          timeoutSecs: 30,
        },
        null,
      );
      expect(onToast).toHaveBeenCalledWith("Subscribed to Internal Portal");
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it("renders dedicated script-gate layout, copies scripts path, and toggles authoring guide templates", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const { container, getByRole, getByText, queryByText } = renderAddSource({
      initialTab: "script",
    });

    await waitFor(() => {
      expect(getByText("Custom scripts are disabled")).toBeTruthy();
    });

    // Dedicated .script-gate container replaces the unpadded .folo-preview card.
    const gate = container.querySelector(".script-gate");
    expect(gate).toBeTruthy();
    expect(container.querySelector(".folo-preview")).toBeNull();
    expect(
      gate?.querySelector(".script-gate-actions button.s-btn.primary"),
    ).toBeTruthy();

    // Copy scripts folder path from the gate bar.
    fireEvent.click(getByRole("button", { name: "Copy path" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("/tmp/papr/scripts");
      expect(getByRole("button", { name: "Copied" })).toBeTruthy();
    });

    // Authoring guide starts collapsed and expands on click.
    const guideToggle = getByRole("button", {
      name: /Script authoring guide & examples/,
    });
    expect(guideToggle.getAttribute("aria-expanded")).toBe("false");
    expect(queryByText("Runtime & inputs")).toBeNull();

    fireEvent.click(guideToggle);
    expect(guideToggle.getAttribute("aria-expanded")).toBe("true");
    expect(getByText("Runtime & inputs")).toBeTruthy();
    expect(getByText("Output format & limits")).toBeTruthy();
    expect(getByText("my_feed.py")).toBeTruthy();

    // Switch template to Node.js and copy it.
    fireEvent.click(getByRole("tab", { name: "Node.js" }));
    expect(getByText("my_feed.js")).toBeTruthy();
    fireEvent.click(getByRole("button", { name: "Copy template" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenLastCalledWith(
        expect.stringContaining("#!/usr/bin/env node"),
      );
    });

    // Switch template to Shell (RSS 2.0).
    fireEvent.click(getByRole("tab", { name: "Shell" }));
    expect(getByText("my_feed.sh")).toBeTruthy();
    expect(
      container.querySelector(".script-template-pre")?.textContent,
    ).toContain('<rss version="2.0">');

    // Collapse the guide again.
    fireEvent.click(guideToggle);
    expect(guideToggle.getAttribute("aria-expanded")).toBe("false");
    expect(queryByText("Runtime & inputs")).toBeNull();
  });

  it("does not auto-call searchFeedDirectory on deep-link initialUrl until the user edits the input", async () => {
    const qc = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const { getByLabelText } = render(
      <QueryClientProvider client={qc}>
        <AddFeedDialog
          initialUrl="https://example.com/deep-link-feed.xml"
          onClose={() => {}}
          onToast={() => {}}
        />
      </QueryClientProvider>,
    );

    // Wait well past the 280ms debounce window: no automatic fetch may fire.
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(h.searchFeedDirectory).not.toHaveBeenCalled();

    // Once the user explicitly edits the input, discovery search resumes.
    const input = getByLabelText("Feed or site URL");
    fireEvent.change(input, {
      target: { value: "https://example.com/edited-feed.xml" },
    });
    await waitFor(
      () => {
        expect(h.searchFeedDirectory).toHaveBeenCalledWith(
          "https://example.com/edited-feed.xml",
          expect.any(String),
        );
      },
      { timeout: 1500 },
    );
  });

  it("resets subscription error banner when switching between tabs", async () => {
    h.addFeed.mockRejectedValueOnce(new Error("Feed server unreachable"));
    const qc = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const { container, getByLabelText, getByRole, findByText } = render(
      <QueryClientProvider client={qc}>
        <AddFeedDialog onClose={() => {}} onToast={() => {}} />
      </QueryClientProvider>,
    );

    const input = getByLabelText("Feed or site URL");
    fireEvent.change(input, {
      target: { value: "https://broken.example.com/feed.xml" },
    });
    fireEvent.click(getByRole("button", { name: "Subscribe" }));

    expect(await findByText(/Feed server unreachable/i)).toBeTruthy();

    // Switching to Podcasts tab clears the error banner.
    fireEvent.click(getByRole("tab", { name: "Podcasts" }));
    expect(container.querySelector(".modal-error")).toBeNull();

    // Switching back to Feed tab keeps the error cleared.
    fireEvent.click(getByRole("tab", { name: "Feed / URL" }));
    expect(container.querySelector(".modal-error")).toBeNull();
  });

  it("renders Read now buttons, skipped status, and localized alert errors for local document imports", async () => {
    h.pickLocalDocuments.mockResolvedValueOnce([
      "/tmp/a.md",
      "/tmp/b.md",
      "/tmp/bad.png",
    ]);
    h.importLocalDocuments.mockResolvedValueOnce([
      {
        path: "/tmp/a.md",
        title: "Imported Note",
        articleId: 101,
        status: "imported",
        error: null,
        isScannedPdf: false,
      },
      {
        path: "/tmp/b.md",
        title: "Unchanged Note",
        articleId: 102,
        status: "skipped",
        error: null,
        isScannedPdf: false,
      },
      {
        path: "/tmp/bad.png",
        title: null,
        articleId: null,
        status: "error",
        error: "localDocUnsupportedFormat: .png",
        isScannedPdf: false,
      },
    ]);

    const onOpenArticle = vi.fn();
    const onToast = vi.fn();
    const qc = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });

    const { getByRole, findByText, getAllByRole } = render(
      <QueryClientProvider client={qc}>
        <AddFeedDialog
          initialTab="local"
          onClose={() => {}}
          onToast={onToast}
          onOpenArticle={onOpenArticle}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(getByRole("button", { name: "Choose files…" }));

    expect(await findByText("Imported Note")).toBeTruthy();
    expect(await findByText("Skipped (unchanged)")).toBeTruthy();

    const alertEl = await findByText("Unsupported file format: .png");
    expect(alertEl.getAttribute("role")).toBe("alert");
    expect(alertEl.className).toContain("modal-error");

    const readNowButtons = getAllByRole("button", { name: "Read now" });
    expect(readNowButtons).toHaveLength(2);
    fireEvent.click(readNowButtons[0]);
    expect(onOpenArticle).toHaveBeenCalledWith(101);
    fireEvent.click(readNowButtons[1]);
    expect(onOpenArticle).toHaveBeenCalledWith(102);

    expect(onToast).toHaveBeenCalledWith("Imported 2 document(s), 1 failed");
  });

  it("shows failure toast when all local document imports fail", async () => {
    h.pickLocalDocuments.mockResolvedValueOnce(["/tmp/huge.pdf"]);
    h.importLocalDocuments.mockResolvedValueOnce([
      {
        path: "/tmp/huge.pdf",
        title: null,
        articleId: null,
        status: "error",
        error: "localDocTooLarge: 50 MB",
        isScannedPdf: false,
      },
    ]);

    const onToast = vi.fn();
    const qc = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });

    const { getByRole, findByText, queryByRole } = render(
      <QueryClientProvider client={qc}>
        <AddFeedDialog
          initialTab="local"
          onClose={() => {}}
          onToast={onToast}
          onOpenArticle={() => {}}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(getByRole("button", { name: "Choose files…" }));

    const alertEl = await findByText("File exceeds the 50 MB size limit");
    expect(alertEl.getAttribute("role")).toBe("alert");
    expect(queryByRole("button", { name: "Read now" })).toBeNull();
    expect(onToast).toHaveBeenCalledWith("Failed to import local documents");
  });

  it("renders a Read now button after clipping a web page and invokes onOpenArticle", async () => {
    h.clipUrl.mockResolvedValueOnce({
      articleId: 777,
      title: "Web Clip Article",
      url: "https://example.com/essay",
      alreadyExisted: false,
      isFallbackBookmark: false,
    });

    const onOpenArticle = vi.fn();
    const onToast = vi.fn();
    const qc = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });

    const { getByLabelText, getByRole, findByRole } = render(
      <QueryClientProvider client={qc}>
        <AddFeedDialog
          initialTab="clip"
          onClose={() => {}}
          onToast={onToast}
          onOpenArticle={onOpenArticle}
        />
      </QueryClientProvider>,
    );

    fireEvent.change(getByLabelText("Web page URL"), {
      target: { value: "https://example.com/essay" },
    });
    fireEvent.click(getByRole("button", { name: "Save to Read Later" }));

    const readBtn = await findByRole("button", { name: "Read now" });
    fireEvent.click(readBtn);
    expect(onOpenArticle).toHaveBeenCalledWith(777);
  });

  it("supports WAI-ARIA tablist label, roving tabindex, Arrow/Home/End navigation, and tabpanel association", () => {
    const qc = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });

    const { getByRole, getAllByRole } = render(
      <QueryClientProvider client={qc}>
        <AddFeedDialog onClose={() => {}} onToast={() => {}} />
      </QueryClientProvider>,
    );

    const tablist = getByRole("tablist");
    expect(tablist.getAttribute("aria-label")).toBeTruthy();

    const tabs = getAllByRole("tab");
    expect(tabs).toHaveLength(10);
    expect(tabs[0].getAttribute("tabindex")).toBe("0");
    expect(
      tabs.slice(1).every((t) => t.getAttribute("tabindex") === "-1"),
    ).toBe(true);

    const panel = getByRole("tabpanel");
    expect(panel.getAttribute("aria-labelledby")).toBe(tabs[0].id);
    expect(tabs[0].getAttribute("aria-controls")).toBe(panel.id);
    expect(
      tabs.slice(1).every((t) => t.getAttribute("aria-controls") === null),
    ).toBe(true);

    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(tabs[1].getAttribute("tabindex")).toBe("0");
    expect(document.activeElement).toBe(tabs[1]);

    fireEvent.keyDown(tabs[1], { key: "End" });
    expect(tabs[9].getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[9]);
    expect(getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(
      tabs[9].id,
    );

    fireEvent.keyDown(tabs[9], { key: "Home" });
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[0]);
  });
});

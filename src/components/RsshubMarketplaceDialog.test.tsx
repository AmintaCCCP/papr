// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { flushVirtualizerTimers } from "../test/virtualizerTeardown";
import { useToasts } from "../toast";
import type { RsshubCatalog, RsshubRouteRow } from "../types";
import { RsshubMarketplacePanel } from "./RsshubMarketplaceDialog";

const SAMPLE_CATALOG: RsshubCatalog = {
  generatedAt: "2026-01-01T00:00:00Z",
  namespaces: {
    bilibili: {
      name: "哔哩哔哩",
      url: "https://www.bilibili.com",
      categories: ["social-media"],
      heat: 500,
      routes: {
        "/bilibili/user/video/:id": {
          path: "user/video/:id",
          name: "UP 主投稿",
          example: "/bilibili/user/video/2267573",
          parameters: { id: "UID" },
          features: {
            requireConfig: false,
            requirePuppeteer: false,
            antiCrawler: false,
            supportBT: false,
            supportPodcast: false,
            supportScihub: false,
          },
        },
        "/bilibili/hot/search": {
          path: "hot/search",
          name: "热搜",
          features: {
            requireConfig: false,
            requirePuppeteer: false,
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
    routePath: "/bilibili/user/video/:id",
    enabled: true,
    envJson: "{}",
    installedAt: "2026-12-10T00:00:00Z",
  },
];

const h = vi.hoisted(() => ({
  rsshubMarketplaceCatalog: vi.fn(async () => SAMPLE_CATALOG),
  rsshubRoutesInstalled: vi.fn(async () => INSTALLED_ROWS),
  engineStatus: vi.fn(async () => ({
    installed: true,
    info: { flavor: "standard" },
  })),
  listFeeds: vi.fn(async () => []),
  rsshubRouteSetEnabled: vi.fn(async () => {}),
  rsshubRouteInstall: vi.fn(async () => {}),
  rsshubTestRoute: vi.fn(async () => ({ articleCount: 5 })),
  openUrl: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: h.openUrl,
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    rsshubMarketplaceCatalog: h.rsshubMarketplaceCatalog,
    rsshubRoutesInstalled: h.rsshubRoutesInstalled,
    engineStatus: h.engineStatus,
    listFeeds: h.listFeeds,
    rsshubRouteSetEnabled: h.rsshubRouteSetEnabled,
    rsshubRouteInstall: h.rsshubRouteInstall,
    rsshubTestRoute: h.rsshubTestRoute,
  };
});

let realGetBoundingClientRect: PropertyDescriptor | undefined;
let realOffsetHeight: PropertyDescriptor | undefined;

beforeEach(async () => {
  await i18n.changeLanguage("en");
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

const renderPanel = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <RsshubMarketplacePanel
        onToast={() => {}}
        onOpenEngineSettings={() => {}}
      />
    </QueryClientProvider>,
  );
};

describe("RsshubMarketplacePanel", () => {
  it("renders tabs with installed count badge and groups routes by site", async () => {
    const { container } = renderPanel();

    const tabs = container.querySelector(".rsshub-tabs")!;

    await waitFor(() => {
      expect(tabs.querySelector(".rsshub-tab-count")?.textContent).toBe("1");
    });

    await waitFor(() => {
      expect(container.querySelector(".rsshub-group-header")).toBeTruthy();
    });

    const group = container.querySelector(".rsshub-group-header")!;
    expect(group.querySelector(".rsshub-group-name")?.textContent).toBe(
      "哔哩哔哩",
    );
    expect(group.querySelector(".rsshub-group-domain")?.textContent).toBe(
      "bilibili.com",
    );
    expect(group.querySelector(".rsshub-group-count")?.textContent).toBe(
      "2 routes",
    );

    const rows = container.querySelectorAll(".rsshub-row");
    expect(rows.length).toBe(2);
    expect(rows[0].querySelector(".rsshub-ns")?.textContent).toBe("哔哩哔哩");

    fireEvent.click(rows[0]);
    const detail = container.querySelector(".rsshub-detail")!;
    expect(detail.querySelector(".rsshub-ns")?.textContent).toBe("哔哩哔哩");
    expect(detail.querySelector(".rsshub-detail-domain")?.textContent).toBe(
      "bilibili.com",
    );
  });

  it("resolves human-readable site name and route name in the Installed tab", async () => {
    const { container, getByRole } = renderPanel();
    const installedTab = getByRole("tab", { name: /Installed/ });
    fireEvent.click(installedTab);

    await waitFor(() => {
      const row = container.querySelector(".rsshub-installed .rsshub-row");
      expect(row).toBeTruthy();
      expect(row!.querySelector(".rsshub-row-title")?.textContent).toBe(
        "UP 主投稿",
      );
      expect(row!.querySelector(".rsshub-row-path")?.textContent).toContain(
        "/bilibili/user/video/:id",
      );
      expect(row!.querySelector(".rsshub-ns")?.textContent).toBe("哔哩哔哩");
    });
  });

  it("renders error StateView with Retry on both Market and Installed tabs", async () => {
    h.rsshubMarketplaceCatalog
      .mockRejectedValueOnce(new Error("catalog broken"))
      .mockResolvedValueOnce(SAMPLE_CATALOG);
    h.rsshubRoutesInstalled.mockRejectedValue(new Error("installed broken"));

    const { container, findByRole, getByRole } = renderPanel();

    // Market tab error -> Retry -> recovers
    const marketRetry = await findByRole("button", { name: "Retry" });
    fireEvent.click(marketRetry);
    await waitFor(() => {
      expect(container.querySelector(".rsshub-group-header")).toBeTruthy();
    });

    // Switch to Installed tab (still failing) -> Retry -> recovers
    fireEvent.click(getByRole("tab", { name: /Installed/ }));
    const installedRetry = await findByRole("button", { name: "Retry" });
    h.rsshubRoutesInstalled.mockResolvedValueOnce(INSTALLED_ROWS);
    fireEvent.click(installedRetry);
    await waitFor(() => {
      expect(
        container.querySelector(".rsshub-installed .rsshub-row"),
      ).toBeTruthy();
    });
  });

  it("routes mutation errors through toast.error instead of short info onToast", async () => {
    useToasts.getState().clear();
    h.rsshubMarketplaceCatalog.mockResolvedValue(SAMPLE_CATALOG);
    h.rsshubRoutesInstalled.mockResolvedValue(INSTALLED_ROWS);
    h.rsshubRouteSetEnabled.mockRejectedValueOnce(new Error("toggle failed"));

    const onToast = vi.fn();
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { getByRole, container } = render(
      <QueryClientProvider client={qc}>
        <RsshubMarketplacePanel
          onToast={onToast}
          onOpenEngineSettings={() => {}}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(getByRole("tab", { name: /Installed/ }));
    const toggle = await waitFor(() => {
      const el = container.querySelector(".rsshub-toggle") as HTMLInputElement;
      expect(el).toBeTruthy();
      return el;
    });
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(useToasts.getState().toasts.at(-1)?.tone).toBe("error");
      expect(useToasts.getState().toasts.at(-1)?.text).toContain(
        "toggle failed",
      );
    });
    expect(onToast).not.toHaveBeenCalled();
    useToasts.getState().clear();
  });

  it("renders GFM tables, links, lists, inline code, and sanitizes XSS in route and parameter descriptions", async () => {
    const mdCatalog: RsshubCatalog = {
      generatedAt: "2026-01-01T00:00:00Z",
      namespaces: {
        netease: {
          name: "网易新闻",
          url: "https://news.163.com",
          categories: ["traditional-media"],
          heat: 900,
          routes: {
            "/163/news/rank/:category/:type?": {
              path: "news/rank/:category/:type?",
              name: "排行榜",
              example: "/163/news/rank/whole/click",
              description: [
                "::: tip",
                "See [RSSHub Docs](https://docs.rsshub.app/routes/traditional-media) for `category` values.",
                ":::",
                "",
                "| Category | Value |",
                "| --- | --- |",
                "| All | `whole` |",
                "| Tech | `tech` |",
                "",
                "- Supports **daily** ranking",
                '<script>alert("xss")</script>',
                "[Bad Link](javascript:alert(1))",
              ].join("\n"),
              parameters: {
                category:
                  "\n| Key | Meaning |\n| --- | --- |\n| `whole` | All news |",
                type: "Use `click` or `cmt`.",
              },
              features: {
                requireConfig: [
                  {
                    name: "NETEASE_COOKIE",
                    optional: true,
                    description:
                      "Copy from `document.cookie` after [logging in](https://news.163.com).",
                  },
                ],
                requirePuppeteer: false,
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

    h.openUrl.mockClear();
    h.rsshubMarketplaceCatalog.mockResolvedValueOnce(mdCatalog);
    h.rsshubRoutesInstalled.mockResolvedValueOnce([]);

    const { container } = renderPanel();
    const row = await waitFor(() => {
      const el = container.querySelector(".rsshub-row");
      expect(el).toBeTruthy();
      return el!;
    });
    fireEvent.click(row);

    const detail = container.querySelector(".rsshub-detail");
    const desc = detail?.querySelector(".rsshub-detail-desc");
    if (!detail || !desc) throw new Error("expected detail and description");
    expect(desc.classList.contains("rsshub-md")).toBe(true);

    // GFM table is rendered inside the horizontal scroll wrapper, not raw pipe syntax
    const tableWrap = desc.querySelector(".rsshub-md-table-wrap");
    const table = tableWrap?.querySelector("table");
    if (!table) throw new Error("expected wrapped table");
    expect(
      Array.from(table.querySelectorAll("thead th")).map(
        (th) => th.textContent,
      ),
    ).toEqual(["Category", "Value"]);
    expect(table.querySelector("tbody td code")?.textContent).toBe("whole");
    expect(desc.textContent).not.toContain("| --- |");
    expect(desc.textContent).not.toContain("::: tip");

    // Admonition converted to blockquote, list and bold rendered
    expect(desc.querySelector("blockquote")).toBeTruthy();
    expect(desc.querySelector("ul li strong")?.textContent).toBe("daily");

    // XSS stripped: no script tag, javascript: href removed
    expect(detail.querySelector("script")).toBeNull();
    const badLink = Array.from(desc.querySelectorAll("a")).find(
      (a) => a.textContent === "Bad Link",
    );
    expect(badLink?.getAttribute("href")).toBeNull();

    // External link has safe rel and opens via Tauri opener on click
    const docsLink = Array.from(desc.querySelectorAll("a")).find(
      (a) => a.textContent === "RSSHub Docs",
    );
    if (!docsLink) throw new Error("expected RSSHub Docs link");
    expect(docsLink.getAttribute("href")).toBe(
      "https://docs.rsshub.app/routes/traditional-media",
    );
    expect(docsLink.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    fireEvent.click(docsLink);
    expect(h.openUrl).toHaveBeenCalledWith(
      "https://docs.rsshub.app/routes/traditional-media",
    );

    // Parameter table description renders as formatted table and is not stuffed into input placeholder
    const fieldHints = detail.querySelectorAll(".rsshub-field-hint.rsshub-md");
    expect(fieldHints.length).toBe(3); // 2 params + 1 env var
    expect(
      fieldHints[0].querySelector(".rsshub-md-table-wrap table"),
    ).toBeTruthy();
    const categoryInput = detail.querySelectorAll(
      ".rsshub-field input",
    )[0] as HTMLInputElement;
    expect(categoryInput.placeholder).toBe("");

    // Inline code in param & env descriptions
    expect(fieldHints[1].querySelector("code")?.textContent).toBe("click");
    expect(fieldHints[2].querySelector("code")?.textContent).toBe(
      "document.cookie",
    );
    const envLink = fieldHints[2].querySelector("a");
    if (!envLink) throw new Error("expected env link");
    expect(envLink.getAttribute("href")).toBe("https://news.163.com");
    fireEvent.click(envLink);
    expect(h.openUrl).toHaveBeenCalledWith("https://news.163.com/");
  });

  it("installs a parameterized route without params, shows Installing busy state, and resets test results when switching routes", async () => {
    useToasts.getState().clear();
    h.rsshubRoutesInstalled.mockResolvedValue([]);
    let resolveInstall!: () => void;
    h.rsshubRouteInstall.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveInstall = resolve;
        }),
    );

    let resolveTest!: (res: { articleCount: number }) => void;
    let testPromise!: Promise<{ articleCount: number }>;
    h.rsshubTestRoute.mockImplementationOnce(() => {
      testPromise = new Promise<{ articleCount: number }>((resolve) => {
        resolveTest = resolve;
      });
      return testPromise;
    });

    const onToast = vi.fn();
    const qc = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const { container, findByText, getByRole } = render(
      <QueryClientProvider client={qc}>
        <RsshubMarketplacePanel
          folderId={null}
          onToast={onToast}
          onOpenEngineSettings={() => {}}
        />
      </QueryClientProvider>,
    );

    const firstRoute = await findByText("UP 主投稿");
    fireEvent.click(firstRoute);

    // Start a test on the first route (prefilled from example), then switch routes before it resolves.
    const testBtn = getByRole("button", { name: "Test" });
    fireEvent.click(testBtn);
    await waitFor(() => {
      expect(h.rsshubTestRoute).toHaveBeenCalledWith(
        "/bilibili/user/video/2267573",
      );
    });

    // Switch to the second route while first test is in flight.
    const secondRoute = await findByText("热搜");
    fireEvent.click(secondRoute);

    // Resolve the stale test response from the previous route — it must not appear on the new route.
    await act(async () => {
      resolveTest({ articleCount: 12 });
      await testPromise;
    });
    expect(container.textContent).not.toContain("12");

    // Switch back to parameterized route and clear its required param.
    fireEvent.click(await findByText("UP 主投稿"));
    const paramInput = container.querySelector(
      ".rsshub-field input",
    ) as HTMLInputElement;
    fireEvent.change(paramInput, { target: { value: "" } });

    // Standalone Install succeeds even without params, showing Installing… and aria-busy.
    const installBtn = getByRole("button", { name: /^Install$/i });
    const installAndSubBtn = getByRole("button", {
      name: /Install & subscribe/i,
    }) as HTMLButtonElement;
    expect(installAndSubBtn.disabled).toBe(true);

    fireEvent.click(installBtn);
    await waitFor(() => {
      expect(installBtn.getAttribute("aria-busy")).toBe("true");
    });
    expect(installBtn.textContent).toContain("Installing");
    expect((installBtn as HTMLButtonElement).disabled).toBe(true);
    expect(installAndSubBtn.disabled).toBe(true);

    resolveInstall();
    await waitFor(() => {
      expect(h.rsshubRouteInstall).toHaveBeenCalledWith(
        "/bilibili/user/video/:id",
      );
      expect(onToast).toHaveBeenCalled();
    });
    expect(
      useToasts.getState().toasts.some((item) => item.tone === "error"),
    ).toBe(false);
  });

  it("supports WAI-ARIA roving tablist keyboard navigation, tabpanel linkage, and icon-only button aria-labels", async () => {
    h.rsshubMarketplaceCatalog.mockResolvedValue(SAMPLE_CATALOG);
    h.rsshubRoutesInstalled.mockResolvedValue(INSTALLED_ROWS);
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { getByRole, container } = render(
      <QueryClientProvider client={qc}>
        <RsshubMarketplacePanel
          onToast={() => {}}
          onOpenEngineSettings={() => {}}
          inlineTabs
        />
      </QueryClientProvider>,
    );

    const tablist = getByRole("tablist");
    expect(tablist.getAttribute("aria-label")).toBeTruthy();

    const marketTab = getByRole("tab", { name: /Market/i });
    const installedTab = getByRole("tab", { name: /Installed/i });
    expect(marketTab.getAttribute("tabindex")).toBe("0");
    expect(installedTab.getAttribute("tabindex")).toBe("-1");

    const marketPanel = getByRole("tabpanel");
    expect(marketPanel.id).toBe(marketTab.getAttribute("aria-controls"));
    expect(installedTab.getAttribute("aria-controls")).toBeNull();
    expect(marketPanel.getAttribute("aria-labelledby")).toBe(marketTab.id);
    // Tablist must not be nested inside its own tabpanel.
    expect(marketPanel.contains(tablist)).toBe(false);

    // ArrowRight switches to Installed tab and moves focus to it.
    marketTab.focus();
    fireEvent.keyDown(tablist, { key: "ArrowRight" });
    await waitFor(() => {
      const nextInstalledTab = getByRole("tab", { name: /Installed/i });
      expect(nextInstalledTab.getAttribute("aria-selected")).toBe("true");
      expect(nextInstalledTab.getAttribute("tabindex")).toBe("0");
      expect(document.activeElement).toBe(nextInstalledTab);
    });

    const installedPanel = getByRole("tabpanel");
    const nextInstalledTab = getByRole("tab", { name: /Installed/i });
    const nextMarketTab = getByRole("tab", { name: /Market/i });
    expect(installedPanel.id).toBe(
      nextInstalledTab.getAttribute("aria-controls"),
    );
    expect(nextMarketTab.getAttribute("aria-controls")).toBeNull();
    expect(installedPanel.getAttribute("aria-labelledby")).toBe(
      nextInstalledTab.id,
    );

    // Installed row icon-only buttons have explicit aria-labels.
    await waitFor(() => {
      expect(
        container.querySelector(".rsshub-installed .rsshub-row"),
      ).toBeTruthy();
    });
    const editEnvBtn = getByRole("button", { name: /Environment variables/i });
    expect(editEnvBtn.getAttribute("aria-label")).toBeTruthy();
    const uninstallBtn = getByRole("button", { name: /Uninstall/i });
    expect(uninstallBtn.getAttribute("aria-label")).toBeTruthy();

    // Open env editor modal and add a row -> remove button has explicit aria-label.
    fireEvent.click(editEnvBtn);
    const addVarBtn = getByRole("button", { name: /Add variable/i });
    fireEvent.click(addVarBtn);
    const removeVarBtn = getByRole("button", { name: /Remove/i });
    expect(removeVarBtn.getAttribute("aria-label")).toBeTruthy();
  });
});

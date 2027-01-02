// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import {
  buildOpmlClient,
  isExportableFeed,
  isPublicFeedUrl,
  normalizeFeedUrl,
  parseOpmlPreviewClient,
} from "../lib/opml";
import type { Feed, Folder, OpmlPreview } from "../types";
import OpmlTransferModal from "./OpmlTransferModal";

const SAMPLE_PREVIEW: OpmlPreview = {
  groups: [
    {
      name: "AI 前沿",
      items: [
        {
          title: "Latent Space",
          xmlUrl: "https://latent.space/feed",
          htmlUrl: "https://latent.space",
          groupName: "AI 前沿",
          folderPath: ["AI 前沿"],
          normalizedUrl: "https://latent.space/feed",
          alreadySubscribed: false,
        },
        {
          title: "OpenAI News",
          xmlUrl: "https://openai.com/news/rss.xml",
          htmlUrl: null,
          groupName: "AI 前沿",
          folderPath: ["AI 前沿"],
          normalizedUrl: "https://openai.com/news/rss.xml",
          alreadySubscribed: true,
        },
        {
          title: "Anthropic Research",
          xmlUrl: "https://anthropic.com/research/rss",
          htmlUrl: null,
          groupName: "AI 前沿",
          folderPath: ["AI 前沿"],
          normalizedUrl: "https://anthropic.com/research/rss",
          alreadySubscribed: false,
        },
      ],
    },
    {
      name: "独立博客",
      items: [
        {
          title: "Simon Willison",
          xmlUrl: "https://simonwillison.net/atom/everything/",
          htmlUrl: "https://simonwillison.net",
          groupName: "独立博客",
          folderPath: ["独立博客"],
          normalizedUrl: "https://simonwillison.net/atom/everything",
          alreadySubscribed: false,
        },
      ],
    },
  ],
  totalFeeds: 4,
  alreadySubscribedCount: 1,
  newFeedsCount: 3,
  groupCount: 2,
};

function makeFeed(
  id: number,
  title: string,
  feedUrl: string,
  folderId: number | null,
): Feed {
  return {
    id,
    title,
    feedUrl,
    siteUrl: null,
    description: null,
    faviconUrl: null,
    folderId,
    sourceType: "rss",
    lastFetchedAt: null,
    fetchError: null,
    unreadCount: 0,
    refreshIntervalMin: null,
    autoTranslate: false,
    openMode: null,
  };
}

const SAMPLE_FOLDERS: Folder[] = [
  { id: 1, name: "AI 前沿", position: 1, parentId: null },
  { id: 2, name: "私密订阅", position: 2, parentId: null },
];

const SAMPLE_FEEDS: Feed[] = [
  makeFeed(10, "Latent Space", "https://latent.space/feed", 1),
  makeFeed(11, "Ahead of AI", "https://magazine.sebastianraschka.com/feed", 1),
  makeFeed(12, "Private Feed", "https://private.example/rss", 2),
  makeFeed(13, "Loose Feed", "https://loose.example/rss", null),
];

describe("OpmlTransferModal", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh");
  });

  afterEach(() => {
    cleanup();
  });

  it("renders import summary, disables already-subscribed items with badge, and submits only selected new feeds", () => {
    const onConfirmImport = vi.fn();
    render(
      <OpmlTransferModal
        mode="import"
        fileName="bestblogs-curated.opml"
        preview={SAMPLE_PREVIEW}
        onClose={vi.fn()}
        onConfirmImport={onConfirmImport}
      />,
    );

    expect(
      screen.getByText(
        /bestblogs-curated\.opml · 共发现 2 个分组、4 个订阅源（其中 1 个已订阅）/,
      ),
    ).toBeTruthy();

    // Already subscribed feed has badge and disabled checkbox
    expect(screen.getByText("已订阅")).toBeTruthy();
    const subscribedCheckbox = screen.getByLabelText(
      "OpenAI News (已订阅)",
    ) as HTMLInputElement;
    expect(subscribedCheckbox.disabled).toBe(true);
    expect(subscribedCheckbox.checked).toBe(true);

    // Default selection counts only the 3 new feeds
    expect(screen.getByText("已选择 3 个新订阅源")).toBeTruthy();
    const confirmBtn = screen.getByRole("button", {
      name: "导入所选 (3)",
    }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);

    fireEvent.click(confirmBtn);
    expect(onConfirmImport).toHaveBeenCalledTimes(1);
    expect(
      onConfirmImport.mock.calls[0][0].map((i: { xmlUrl: string }) => i.xmlUrl),
    ).toEqual([
      "https://latent.space/feed",
      "https://anthropic.com/research/rss",
      "https://simonwillison.net/atom/everything/",
    ]);
  });

  it("supports search filtering across folder names, feed titles, and URLs", () => {
    render(
      <OpmlTransferModal
        mode="import"
        preview={SAMPLE_PREVIEW}
        onClose={vi.fn()}
        onConfirmImport={vi.fn()}
      />,
    );

    const searchInput = screen.getByLabelText("筛选分组或订阅源");

    // Search by feed URL inside a collapsed folder auto-expands it
    fireEvent.change(searchInput, { target: { value: "simonwillison.net" } });
    expect(screen.getByText("Simon Willison")).toBeTruthy();
    expect(screen.queryByText("Latent Space")).toBeNull();

    // No match state
    fireEvent.change(searchInput, { target: { value: "nonexistent-xyz" } });
    expect(screen.getByText("未找到匹配的分组或订阅源")).toBeTruthy();
  });

  it("cascades folder checkbox selection and supports select-all-new / deselect-all", () => {
    render(
      <OpmlTransferModal
        mode="import"
        preview={SAMPLE_PREVIEW}
        onClose={vi.fn()}
        onConfirmImport={vi.fn()}
      />,
    );

    const aiFolderCheckbox = screen.getByLabelText(
      "选择分组 AI 前沿",
    ) as HTMLInputElement;
    expect(aiFolderCheckbox.checked).toBe(true);
    expect(aiFolderCheckbox.indeterminate).toBe(false);

    // Uncheck one feed in AI 前沿 -> folder becomes indeterminate, total drops to 2
    const latentCheckbox = screen
      .getByText("Latent Space")
      .closest("label")
      ?.querySelector('input[type="checkbox"]') as HTMLInputElement;
    fireEvent.click(latentCheckbox);
    expect(aiFolderCheckbox.indeterminate).toBe(true);
    expect(screen.getByText("已选择 2 个新订阅源")).toBeTruthy();

    // Click Deselect all -> 0 selected and submit button disabled
    fireEvent.click(screen.getByRole("button", { name: "取消全选" }));
    expect(screen.getByText("已选择 0 个新订阅源")).toBeTruthy();
    expect(
      (
        screen.getByRole("button", {
          name: "导入所选 (0)",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    // Click Select all new -> back to 3 selected
    fireEvent.click(screen.getByRole("button", { name: "全选新增" }));
    expect(screen.getByText("已选择 3 个新订阅源")).toBeTruthy();
  });

  it("supports selective export mode by unchecking a folder and emitting only selected feed IDs", () => {
    const onConfirmExport = vi.fn();
    render(
      <OpmlTransferModal
        mode="export"
        feeds={SAMPLE_FEEDS}
        folders={SAMPLE_FOLDERS}
        onClose={vi.fn()}
        onConfirmExport={onConfirmExport}
      />,
    );

    expect(screen.getByText("选择导出 OPML")).toBeTruthy();
    expect(screen.getByText("已选择 4 个订阅源")).toBeTruthy();

    // Uncheck the private folder
    const privateFolderCheckbox = screen.getByLabelText(
      "选择分组 私密订阅",
    ) as HTMLInputElement;
    fireEvent.click(privateFolderCheckbox);
    expect(screen.getByText("已选择 3 个订阅源")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "导出所选 (3)" }));
    expect(onConfirmExport).toHaveBeenCalledTimes(1);
    expect(onConfirmExport).toHaveBeenCalledWith([10, 11, 13]);
  });

  it("parses and builds OPML client-side with normalized URL deduplication", () => {
    expect(normalizeFeedUrl("HTTPS://Example.COM:443/feed/")).toBe(
      "https://example.com/feed",
    );

    const xml = buildOpmlClient(SAMPLE_FOLDERS, SAMPLE_FEEDS, [10, 13]);
    expect(xml).toContain("AI 前沿");
    expect(xml).toContain("https://latent.space/feed");
    expect(xml).toContain("https://loose.example/rss");
    expect(xml).not.toContain("私密订阅");
    expect(xml).not.toContain("https://private.example/rss");

    const preview = parseOpmlPreviewClient(xml, [
      "HTTPS://LATENT.SPACE:443/feed/",
    ]);
    expect(preview.totalFeeds).toBe(2);
    expect(preview.alreadySubscribedCount).toBe(1);
    expect(preview.newFeedsCount).toBe(1);

    // Web fallback filters the same unsafe URLs as the Rust importer.
    expect(isPublicFeedUrl("http://localhost:8080/feed")).toBe(false);
    expect(isPublicFeedUrl("http://192.168.1.10/rss")).toBe(false);
    expect(isPublicFeedUrl("file:///etc/passwd")).toBe(false);
    expect(isPublicFeedUrl("https://public.example/feed")).toBe(true);
    const filtered = parseOpmlPreviewClient(
      `<opml version="2.0"><head/><body>
        <outline text="Local" xmlUrl="http://127.0.0.1/rss"/>
        <outline text="Public" xmlUrl="https://public.example/feed"/>
      </body></opml>`,
    );
    expect(filtered.totalFeeds).toBe(1);

    // Non-HTTP sources stay out of export and the export picker.
    const localDoc = {
      ...makeFeed(99, "Local Doc", "papr-internal://local-library/doc", null),
      sourceType: "local_document" as const,
    };
    expect(isExportableFeed(localDoc)).toBe(false);
    expect(
      buildOpmlClient(SAMPLE_FOLDERS, [...SAMPLE_FEEDS, localDoc], [10, 99]),
    ).not.toContain("papr-internal://local-library/doc");
  });

  it("marks backdrop with modal overlay attributes and renders Japanese copy", async () => {
    await i18n.changeLanguage("ja");
    render(
      <OpmlTransferModal
        mode="import"
        fileName="feeds.opml"
        preview={SAMPLE_PREVIEW}
        onClose={vi.fn()}
        onConfirmImport={vi.fn()}
      />,
    );

    const backdrop = document.querySelector(".opml-transfer-backdrop");
    expect(backdrop?.getAttribute("data-papr-overlay")).toBe("modal");
    expect(backdrop?.getAttribute("data-papr-overlay-id")).toBe(
      "opml-transfer",
    );
    expect(screen.getByText("OPML インポートプレビュー")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "新規をすべて選択" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "選択をすべて解除" }),
    ).toBeTruthy();
  });

  it("switches batch select/deselect buttons to filter-scoped labels when searching", () => {
    render(
      <OpmlTransferModal
        mode="import"
        preview={SAMPLE_PREVIEW}
        onClose={vi.fn()}
        onConfirmImport={vi.fn()}
      />,
    );

    const searchInput = screen.getByLabelText("筛选分组或订阅源");
    fireEvent.change(searchInput, { target: { value: "Simon" } });

    const deselectFiltered = screen.getByRole("button", {
      name: "取消筛选结果",
    });
    const selectFiltered = screen.getByRole("button", {
      name: "全选筛选结果",
    });

    // Deselecting filtered only unchecks Simon Willison (2 feeds remain selected)
    fireEvent.click(deselectFiltered);
    expect(screen.getByText("已选择 2 个新订阅源")).toBeTruthy();

    // Selecting filtered re-checks Simon Willison (back to 3)
    fireEvent.click(selectFiltered);
    expect(screen.getByText("已选择 3 个新订阅源")).toBeTruthy();
  });

  it("exposes aria-expanded on folder title buttons and polite status regions for summary and empty search", () => {
    render(
      <OpmlTransferModal
        mode="import"
        preview={SAMPLE_PREVIEW}
        onClose={vi.fn()}
        onConfirmImport={vi.fn()}
      />,
    );

    const summary = document.querySelector(".opml-transfer-summary");
    expect(summary?.getAttribute("role")).toBe("status");
    expect(summary?.getAttribute("aria-live")).toBe("polite");

    const toggleBtn = document.querySelector(
      ".opml-folder-toggle",
    ) as HTMLButtonElement;
    const titleBtn = document.querySelector(
      ".opml-folder-title-btn",
    ) as HTMLButtonElement;
    expect(titleBtn.getAttribute("aria-expanded")).toBe("true");
    const controlsId = titleBtn.getAttribute("aria-controls");
    expect(controlsId).toBeTruthy();
    expect(toggleBtn.getAttribute("aria-controls")).toBe(controlsId);
    expect(document.getElementById(controlsId ?? "")).toBeTruthy();

    fireEvent.click(titleBtn);
    expect(titleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(titleBtn.getAttribute("aria-controls")).toBeNull();
    expect(toggleBtn.getAttribute("aria-controls")).toBeNull();

    const searchInput = screen.getByLabelText("筛选分组或订阅源");
    fireEvent.change(searchInput, { target: { value: "no-match-xyz" } });
    const empty = document.querySelector(".opml-transfer-empty");
    expect(empty?.getAttribute("role")).toBe("status");
    expect(empty?.getAttribute("aria-live")).toBe("polite");
  });
});

// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useToasts } from "../toast";
import type { HighlightWithArticle } from "../types";
import {
  defaultHighlightsFilename,
  exportHighlightsToNotion,
  exportHighlightsToSiYuan,
  filterHighlights,
  formatHighlightsMarkdown,
  groupHighlightsByArticle,
  isNotionExportReady,
  isSiyuanExportReady,
} from "./highlightExport";

const apiMock = vi.hoisted(() => ({
  exportHighlightsNotion: vi.fn(),
  exportHighlightsSiyuan: vi.fn(),
  openUrl: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: apiMock.openUrl,
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    exportHighlightsNotion: apiMock.exportHighlightsNotion,
    exportHighlightsSiyuan: apiMock.exportHighlightsSiyuan,
  };
});

function mockT(key: string, options?: Record<string, unknown>): string {
  return options ? `${key}:${JSON.stringify(options)}` : key;
}

function makeHl(
  overrides: Partial<HighlightWithArticle>,
): HighlightWithArticle {
  return {
    id: 1,
    articleId: 10,
    quote: "Warm paper surfaces keep focus on the prose.",
    prefix: "",
    suffix: "",
    textOffset: 0,
    color: "yellow",
    note: "",
    createdAt: "2026-12-18T10:00:00Z",
    articleTitle: "Editorial Quiet Design",
    articleUrl: "https://example.com/editorial-quiet",
    feedId: 100,
    feedTitle: "Design Notes",
    publishedAt: "2026-12-17T08:00:00Z",
    ...overrides,
  };
}

describe("filterHighlights", () => {
  const items = [
    makeHl({
      id: 1,
      quote: "Rust memory safety",
      color: "yellow",
      note: "great point",
      feedId: 1,
      feedTitle: "Systems Weekly",
      articleTitle: "Ownership in Practice",
    }),
    makeHl({
      id: 2,
      quote: "Typography rhythm",
      color: "blue",
      note: "",
      feedId: 2,
      feedTitle: "Design Notes",
      articleTitle: "Setting Serif Type",
    }),
    makeHl({
      id: 3,
      quote: "Local-first archives",
      color: "green",
      note: "check SQLite schema",
      feedId: 1,
      feedTitle: "Systems Weekly",
      articleTitle: "Offline Software",
    }),
  ];

  it("matches across quote, note, articleTitle, and feedTitle", () => {
    expect(
      filterHighlights(items, {
        query: "sqlite",
        color: null,
        feedId: null,
        notesOnly: false,
      }).map((h) => h.id),
    ).toEqual([3]);

    expect(
      filterHighlights(items, {
        query: "serif",
        color: null,
        feedId: null,
        notesOnly: false,
      }).map((h) => h.id),
    ).toEqual([2]);
  });

  it("filters by color, feedId, and notesOnly together", () => {
    expect(
      filterHighlights(items, {
        query: "",
        color: "yellow",
        feedId: 1,
        notesOnly: true,
      }).map((h) => h.id),
    ).toEqual([1]);

    expect(
      filterHighlights(items, {
        query: "",
        color: "blue",
        feedId: null,
        notesOnly: true,
      }),
    ).toEqual([]);
  });
});

describe("groupHighlightsByArticle", () => {
  it("groups by article and orders passages by textOffset within each article", () => {
    const items = [
      makeHl({ id: 2, articleId: 10, textOffset: 120, quote: "Second" }),
      makeHl({ id: 3, articleId: 20, textOffset: 0, quote: "Other article" }),
      makeHl({ id: 1, articleId: 10, textOffset: 10, quote: "First" }),
    ];
    const groups = groupHighlightsByArticle(items);
    expect(groups).toHaveLength(2);
    expect(groups[0].articleId).toBe(10);
    expect(groups[0].highlights.map((h) => h.quote)).toEqual([
      "First",
      "Second",
    ]);
    expect(groups[1].articleId).toBe(20);
  });
});

describe("formatHighlightsMarkdown", () => {
  it("produces valid YAML frontmatter, source links, multi-line blockquotes, and notes", () => {
    const md = formatHighlightsMarkdown(
      [
        makeHl({
          id: 1,
          quote: "Line one\nLine two",
          note: "Personal reflection",
        }),
        makeHl({
          id: 2,
          articleId: 20,
          articleTitle: "No URL Post",
          articleUrl: null,
          feedTitle: "Local Feed",
          publishedAt: null,
          quote: "Plain quote",
          note: "",
        }),
      ],
      { exportedAt: "2026-12-19T04:00:00.000Z" },
    );

    expect(md).toContain('---\ntitle: "Papr Highlights"\n');
    expect(md).toContain("exportedAt: 2026-12-19T04:00:00Z\n");
    expect(md).toContain("count: 2\n");
    expect(md).toContain("tags:\n  - papr\n  - highlights\n---");
    expect(md).toContain(
      "## [Editorial Quiet Design](https://example.com/editorial-quiet)",
    );
    expect(md).toContain("*Design Notes · 2026-12-17*");
    expect(md).toContain("> Line one\n> Line two\n\nPersonal reflection");
    expect(md).toContain("## No URL Post\n\n*Local Feed*\n\n> Plain quote");
  });

  it("formats single-article exports with article metadata in frontmatter", () => {
    const md = formatHighlightsMarkdown([makeHl({ id: 1 })], {
      singleArticle: true,
      exportedAt: "2026-12-19T04:00:00Z",
    });
    expect(md).toContain('title: "Editorial Quiet Design"');
    expect(md).toContain("url: https://example.com/editorial-quiet");
    expect(md).toContain('feedTitle: "Design Notes"');
    expect(md).toContain("publishedAt: 2026-12-17");
  });
});

describe("defaultHighlightsFilename", () => {
  it("sanitizes article titles and falls back to dated Papr Highlights name", () => {
    expect(defaultHighlightsFilename({ date: "2026-12-19" })).toBe(
      "Papr Highlights 2026-12-19.md",
    );
    expect(
      defaultHighlightsFilename({ articleTitle: "A/B: Testing *Notes*" }),
    ).toBe("A_B_ Testing _Notes_ - Highlights.md");
  });
});

describe("isNotionExportReady", () => {
  it("requires enabled along with non-empty token and databaseId", () => {
    expect(isNotionExportReady(null)).toBe(false);
    expect(isNotionExportReady(undefined)).toBe(false);
    expect(
      isNotionExportReady({ enabled: true, token: "   ", databaseId: "db-1" }),
    ).toBe(false);
    expect(
      isNotionExportReady({ enabled: true, token: "ntn_1", databaseId: "   " }),
    ).toBe(false);
    expect(
      isNotionExportReady({
        enabled: false,
        token: "ntn_1",
        databaseId: "db-1",
      }),
    ).toBe(false);
    expect(
      isNotionExportReady({
        enabled: true,
        token: "ntn_1",
        databaseId: "db-1",
      }),
    ).toBe(true);
  });
});

describe("isSiyuanExportReady", () => {
  it("requires enabled along with non-empty token and notebookId", () => {
    expect(isSiyuanExportReady(null)).toBe(false);
    expect(isSiyuanExportReady(undefined)).toBe(false);
    expect(
      isSiyuanExportReady({ enabled: true, token: "   ", notebookId: "nb-1" }),
    ).toBe(false);
    expect(
      isSiyuanExportReady({ enabled: true, token: "sy_1", notebookId: "   " }),
    ).toBe(false);
    expect(
      isSiyuanExportReady({
        enabled: false,
        token: "sy_1",
        notebookId: "nb-1",
      }),
    ).toBe(false);
    expect(
      isSiyuanExportReady({
        enabled: true,
        token: "sy_1",
        notebookId: "nb-1",
      }),
    ).toBe(true);
  });
});

describe("exportHighlightsToNotion", () => {
  beforeEach(() => {
    apiMock.exportHighlightsNotion.mockReset();
    apiMock.openUrl.mockReset();
    apiMock.openUrl.mockResolvedValue(undefined);
    useToasts.getState().clear();
  });

  it("skips API call and emits unconfigured toast when credentials are missing or disabled", async () => {
    const onToast = vi.fn();
    const onError = vi.fn();

    await exportHighlightsToNotion({
      config: { enabled: true, token: "ntn_1", databaseId: "   " },
      title: "Papr Highlights",
      content: "> quote",
      count: 2,
      t: mockT,
      onToast,
      onError,
    });

    await exportHighlightsToNotion({
      config: { enabled: false, token: "ntn_1", databaseId: "db-1" },
      title: "Papr Highlights",
      content: "> quote",
      count: 2,
      t: mockT,
      onToast,
      onError,
    });

    expect(apiMock.exportHighlightsNotion).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledTimes(2);
    expect(onToast).toHaveBeenCalledWith("highlights.notionNotConfigured");
    expect(onError).not.toHaveBeenCalled();
  });

  it("exports with url and fieldMapping and pushes clickable toast action when outcome includes url", async () => {
    apiMock.exportHighlightsNotion.mockResolvedValue({
      url: "https://notion.so/page-123",
    });
    const onToast = vi.fn();
    const onError = vi.fn();

    await exportHighlightsToNotion({
      config: {
        enabled: true,
        token: "ntn_tok",
        databaseId: "db-42",
        fieldMapping: { title: "Name" },
      },
      title: "Article - Highlights",
      content: "> quote",
      count: 3,
      url: "https://example.com/article",
      t: mockT,
      onToast,
      onError,
    });

    expect(apiMock.exportHighlightsNotion).toHaveBeenCalledWith({
      token: "ntn_tok",
      databaseId: "db-42",
      title: "Article - Highlights",
      content: "> quote",
      url: "https://example.com/article",
      fieldMapping: { title: "Name" },
    });
    expect(onToast).not.toHaveBeenCalled();
    const toasts = useToasts.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.text).toBe('highlights.exportNotionDone:{"count":3}');
    expect(toasts[0]?.action?.label).toBe("common.open");
    toasts[0]?.action?.run();
    expect(apiMock.openUrl).toHaveBeenCalledWith("https://notion.so/page-123");
    expect(onError).not.toHaveBeenCalled();
  });

  it("formats plain completion toast when outcome has no url and omits undefined input url", async () => {
    apiMock.exportHighlightsNotion.mockResolvedValue({});
    const onToast = vi.fn();
    const onError = vi.fn();

    await exportHighlightsToNotion({
      config: {
        enabled: true,
        token: "ntn_tok",
        databaseId: "db-42",
      },
      title: "Papr Highlights 2026-12-23",
      content: "> quote",
      count: 1,
      t: mockT,
      onToast,
      onError,
    });

    expect(apiMock.exportHighlightsNotion).toHaveBeenCalledWith({
      token: "ntn_tok",
      databaseId: "db-42",
      title: "Papr Highlights 2026-12-23",
      content: "> quote",
      fieldMapping: undefined,
    });
    expect(onToast).toHaveBeenCalledWith(
      'highlights.exportNotionDone:{"count":1}',
    );
    expect(onError).not.toHaveBeenCalled();
  });

  it("forwards thrown errors to onError without emitting a toast", async () => {
    const err = new Error("Notion API failed");
    apiMock.exportHighlightsNotion.mockRejectedValue(err);
    const onToast = vi.fn();
    const onError = vi.fn();

    await exportHighlightsToNotion({
      config: {
        enabled: true,
        token: "ntn_tok",
        databaseId: "db-42",
      },
      title: "Papr Highlights",
      content: "> quote",
      count: 2,
      t: mockT,
      onToast,
      onError,
    });

    expect(onError).toHaveBeenCalledWith(err);
    expect(onToast).not.toHaveBeenCalled();
  });
});

describe("exportHighlightsToSiYuan", () => {
  beforeEach(() => {
    apiMock.exportHighlightsSiyuan.mockReset();
  });

  it("skips API call and emits unconfigured toast when credentials are missing", async () => {
    const onToast = vi.fn();
    const onError = vi.fn();

    await exportHighlightsToSiYuan({
      config: null,
      title: "Papr Highlights",
      content: "> quote",
      count: 2,
      t: mockT,
      onToast,
      onError,
    });

    expect(apiMock.exportHighlightsSiyuan).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith("highlights.siyuanNotConfigured");
    expect(onError).not.toHaveBeenCalled();
  });

  it("exports with endpoint and folderPath normalized to null when omitted and formats path toast", async () => {
    apiMock.exportHighlightsSiyuan.mockResolvedValue("/Papr/Highlights");
    const onToast = vi.fn();
    const onError = vi.fn();

    await exportHighlightsToSiYuan({
      config: {
        enabled: true,
        token: "sy_tok",
        notebookId: "nb-1",
      },
      title: "Papr Highlights 2026-12-23",
      content: "> quote",
      count: 4,
      t: mockT,
      onToast,
      onError,
    });

    expect(apiMock.exportHighlightsSiyuan).toHaveBeenCalledWith({
      endpoint: null,
      token: "sy_tok",
      notebookId: "nb-1",
      folderPath: null,
      title: "Papr Highlights 2026-12-23",
      content: "> quote",
    });
    expect(onToast).toHaveBeenCalledWith(
      'highlights.exportSiyuanDone:{"count":4,"path":"/Papr/Highlights"}',
    );
    expect(onError).not.toHaveBeenCalled();
  });

  it("forwards explicit endpoint and folderPath when configured", async () => {
    apiMock.exportHighlightsSiyuan.mockResolvedValue("/Custom/Doc");
    const onToast = vi.fn();
    const onError = vi.fn();

    await exportHighlightsToSiYuan({
      config: {
        enabled: true,
        endpoint: "http://127.0.0.1:6806",
        token: "sy_tok",
        notebookId: "nb-1",
        folderPath: "/Custom",
      },
      title: "Article - Highlights",
      content: "> quote",
      count: 1,
      t: mockT,
      onToast,
      onError,
    });

    expect(apiMock.exportHighlightsSiyuan).toHaveBeenCalledWith({
      endpoint: "http://127.0.0.1:6806",
      token: "sy_tok",
      notebookId: "nb-1",
      folderPath: "/Custom",
      title: "Article - Highlights",
      content: "> quote",
    });
    expect(onToast).toHaveBeenCalledWith(
      'highlights.exportSiyuanDone:{"count":1,"path":"/Custom/Doc"}',
    );
    expect(onError).not.toHaveBeenCalled();
  });

  it("forwards thrown errors to onError without emitting a toast", async () => {
    const err = new Error("SiYuan unreachable");
    apiMock.exportHighlightsSiyuan.mockRejectedValue(err);
    const onToast = vi.fn();
    const onError = vi.fn();

    await exportHighlightsToSiYuan({
      config: {
        enabled: true,
        token: "sy_tok",
        notebookId: "nb-1",
      },
      title: "Papr Highlights",
      content: "> quote",
      count: 2,
      t: mockT,
      onToast,
      onError,
    });

    expect(onError).toHaveBeenCalledWith(err);
    expect(onToast).not.toHaveBeenCalled();
  });
});

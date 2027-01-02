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
import type { HighlightWithArticle } from "../types";
import HighlightsView from "./HighlightsView";
import WikiCompileDialog, {
  slugifyWikiTitle,
  type WikiDraftBatch,
  type WikiExistingPage,
  type WikiMergePreview,
  type WikiWriteResult,
} from "./WikiCompileDialog";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(
    async () => null,
  ),
  listAllHighlights: vi.fn<() => Promise<HighlightWithArticle[]>>(
    async () => [],
  ),
  getSetting: vi.fn<(k: string) => Promise<string | null>>(async () => null),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: tauriMocks.invoke,
  Channel: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listAllHighlights: tauriMocks.listAllHighlights,
    getSetting: tauriMocks.getSetting,
  };
});

const SAMPLE_HIGHLIGHTS: HighlightWithArticle[] = [
  {
    id: 1,
    articleId: 101,
    quote:
      "Raft decomposes consensus into three relatively independent subproblems: leader election, log replication, and safety.",
    prefix: "",
    suffix: "",
    textOffset: 12,
    color: "yellow",
    note: "与 Paxos 相比，模块边界更利于工程落地",
    createdAt: "2026-12-18T10:00:00Z",
    articleTitle: "In Search of an Understandable Consensus Algorithm",
    articleUrl: "https://raft.github.io/raft.pdf",
    feedId: 1,
    feedTitle: "Systems Papers",
    publishedAt: "2026-12-17T08:00:00Z",
  },
  {
    id: 2,
    articleId: 102,
    quote:
      "In local-first software, the availability of data on your own device is primary, and the cloud is merely a backup or sync relay.",
    prefix: "",
    suffix: "",
    textOffset: 44,
    color: "green",
    note: "本地优先核心定义",
    createdAt: "2026-12-19T11:00:00Z",
    articleTitle: "Local-First Software: You Own Your Data",
    articleUrl: "https://www.inkandswitch.com/local-first/",
    feedId: 2,
    feedTitle: "Ink & Switch",
    publishedAt: "2026-12-18T08:00:00Z",
  },
];

const EXISTING_PAGES: WikiExistingPage[] = [
  {
    relativePath: "wiki/systems/raft-consensus.md",
    title: "分布式共识与 Raft 演进",
    domain: "systems",
    slug: "raft-consensus",
    tags: ["consensus"],
    sources: ["In Search of an Understandable Consensus Algorithm"],
    updated: "2026-12-10",
    excerpt: "Existing summary",
    lineCount: 24,
  },
];

const SAMPLE_BATCH: WikiDraftBatch = {
  batchId: "draft-20261226-060000-001",
  vaultPath: "/tmp/reading-wiki",
  createdAt: "2026-12-26T06:00:00Z",
  updatedAt: "2026-12-26T06:00:00Z",
  sourceHighlightCount: 2,
  sourceArticleCount: 2,
  drafts: [
    {
      id: "d1-raft-consensus",
      title: "分布式共识与 Raft 演进",
      slug: "raft-consensus",
      domain: "systems",
      tags: ["consensus", "distributed"],
      summaryParagraphs: [
        "Raft 通过将分布式共识拆解为领导者选举、日志复制与安全性约束三个子问题，显著降低了工程复杂度。",
      ],
      quotes: [
        {
          highlightId: 1,
          articleId: 101,
          articleTitle: "In Search of an Understandable Consensus Algorithm",
          articleUrl: "https://raft.github.io/raft.pdf",
          quote:
            "Raft decomposes consensus into three relatively independent subproblems: leader election, log replication, and safety.",
          note: "与 Paxos 相比，模块边界更利于工程落地",
          verified: true,
          rejectionReason: null,
        },
      ],
      rejectedQuotes: [
        {
          highlightId: null,
          articleId: 101,
          articleTitle: "",
          articleUrl: null,
          quote: "Fabricated quote not in original highlight.",
          note: "",
          verified: false,
          rejectionReason: "未能与原始划线或批注完成逐字匹配（已拦截）",
        },
      ],
      verifiedCount: 1,
      totalCandidateQuotes: 2,
      mode: "merge",
      existingMatch: EXISTING_PAGES[0],
      keep: true,
    },
    {
      id: "d2-local-first-sovereignty",
      title: "本地优先软件的数据主权",
      slug: "local-first-sovereignty",
      domain: "local-first",
      tags: ["local-first"],
      summaryParagraphs: [
        "本地优先软件将本机数据可用性放在首位，云端仅作为备份与同步中继。",
      ],
      quotes: [
        {
          highlightId: 2,
          articleId: 102,
          articleTitle: "Local-First Software: You Own Your Data",
          articleUrl: "https://www.inkandswitch.com/local-first/",
          quote:
            "In local-first software, the availability of data on your own device is primary, and the cloud is merely a backup or sync relay.",
          note: "本地优先核心定义",
          verified: true,
          rejectionReason: null,
        },
      ],
      rejectedQuotes: [],
      verifiedCount: 1,
      totalCandidateQuotes: 1,
      mode: "create",
      existingMatch: null,
      keep: true,
    },
  ],
};

function setupDefaultInvokeMocks(opts?: { savedBatches?: WikiDraftBatch[] }) {
  tauriMocks.invoke.mockImplementation(async (cmd: string, args?: unknown) => {
    switch (cmd) {
      case "wiki_scan_vault":
        return EXISTING_PAGES;
      case "wiki_list_drafts":
        return opts?.savedBatches ?? [];
      case "wiki_compile_highlights":
        return SAMPLE_BATCH;
      case "wiki_preview_merge": {
        const draft = (args as { draft: WikiDraftBatch["drafts"][0] }).draft;
        const rel = `wiki/${draft.domain}/${draft.slug}.md`;
        const preview: WikiMergePreview = {
          relativePath: rel,
          targetExists: draft.mode === "merge",
          existingLineCount: draft.mode === "merge" ? 24 : 0,
          newLineCount: 42,
          addedQuoteCount: draft.quotes.length,
          summary:
            draft.mode === "merge"
              ? "已有页面共 24 行，增量合并后 42 行（新增 1 条逐字引文，写入前自动备份至 .drafts/.backups/）"
              : "将新建页面（42 行，包含 1 条已核验逐字引文）",
          renderedMarkdown: "# preview",
        };
        return preview;
      }
      case "wiki_save_draft":
        return (args as { batch: WikiDraftBatch }).batch;
      case "wiki_approve_batch": {
        const res: WikiWriteResult = {
          batchId: SAMPLE_BATCH.batchId,
          writtenPaths: [
            "wiki/systems/raft-consensus.md",
            "wiki/local-first/local-first-sovereignty.md",
          ],
          backupPaths: [
            ".drafts/.backups/systems__raft-consensus__20261226.md",
          ],
          indexUpdated: true,
          sourcesUpdated: true,
        };
        return res;
      }
      case "wiki_pick_vault_folder":
        return "/tmp/picked-vault";
      default:
        return null;
    }
  });
}

describe("WikiCompileDialog & HighlightsView integration", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh");
    tauriMocks.invoke.mockReset();
    tauriMocks.listAllHighlights.mockResolvedValue(SAMPLE_HIGHLIGHTS);
    tauriMocks.getSetting.mockResolvedValue(
      JSON.stringify({
        builtins: {
          obsidian: { vaultPath: "/tmp/reading-wiki" },
        },
      }),
    );
    setupDefaultInvokeMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("slugifies titles safely without path traversal, matching Rust sanitize_segment", () => {
    expect(slugifyWikiTitle("Raft Consensus & Log Replication")).toBe(
      "raft-consensus-log-replication",
    );
    expect(slugifyWikiTitle("../../etc/passwd")).toBe("etc-passwd");
    expect(slugifyWikiTitle("   ")).toBe("untitled");
    // Interpunct `·` is stripped like Rust `sanitize_segment` (not turned into `-`).
    expect(slugifyWikiTitle("foo·bar")).toBe("foobar");
    // Windows reserved device names are suffixed with `-page`.
    expect(slugifyWikiTitle("CON")).toBe("con-page");
    expect(slugifyWikiTitle("prn")).toBe("prn-page");
    expect(slugifyWikiTitle("COM1")).toBe("com1-page");
    expect(slugifyWikiTitle("lpt9")).toBe("lpt9-page");
  });

  it("adds Compile to Wiki button in HighlightsView topbar without hiding export menu", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onToast = vi.fn();

    render(
      <QueryClientProvider client={qc}>
        <HighlightsView onToast={onToast} />
      </QueryClientProvider>,
    );

    const compileBtn = await screen.findByRole("button", {
      name: "编译高亮到知识库",
    });
    expect(compileBtn).toBeTruthy();
    await waitFor(() => {
      expect((compileBtn as HTMLButtonElement).disabled).toBe(false);
    });

    // Existing export button stays visible and functional.
    const exportBtn = document.querySelector(
      ".hl-lib-export-btn",
    ) as HTMLButtonElement | null;
    expect(exportBtn).toBeTruthy();

    fireEvent.click(compileBtn);

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeTruthy();
    expect(screen.getByText("编译高亮到知识库")).toBeTruthy();
    expect(screen.getByText(/\/tmp\/reading-wiki/)).toBeTruthy();
  });

  it("recovers saved .drafts batches and supports editing, saving, and approving", async () => {
    setupDefaultInvokeMocks({ savedBatches: [SAMPLE_BATCH] });
    const onClose = vi.fn();
    const onToast = vi.fn();

    render(
      <WikiCompileDialog
        highlights={SAMPLE_HIGHLIGHTS}
        initialVaultPath="/tmp/reading-wiki"
        onClose={onClose}
        onToast={onToast}
      />,
    );

    // Interruption recovery banner should appear.
    const restoreBtn = await screen.findByRole("button", {
      name: "恢复上次草稿",
    });
    fireEvent.click(restoreBtn);

    // First draft is merge mode with verbatim badge + intercepted quote box.
    expect(await screen.findByText("已通过 1/2 条原话逐字核验")).toBeTruthy();
    expect(
      screen.getByText(/已自动拦截 1 条未通过逐字核验的候选引文/),
    ).toBeTruthy();
    expect(
      screen.getByText(/审批写入前将自动备份原文并增量合并新引文/),
    ).toBeTruthy();

    // Switch to second draft (create mode) and edit title -> slug updates.
    const secondTab = screen.getByRole("tab", {
      name: /本地优先软件的数据主权/,
    });
    fireEvent.click(secondTab);

    const titleInput = screen.getByLabelText("标题") as HTMLInputElement;
    fireEvent.change(titleInput, {
      target: { value: "Local First Data Ownership" },
    });
    const pathInput = screen.getByLabelText("路径") as HTMLInputElement;
    expect(pathInput.value).toBe(
      "wiki/local-first/local-first-data-ownership.md",
    );

    // Save draft locally
    const saveDraftBtn = screen.getByRole("button", {
      name: "保存草稿",
    });
    fireEvent.click(saveDraftBtn);
    await waitFor(() => {
      expect(tauriMocks.invoke).toHaveBeenCalledWith(
        "wiki_save_draft",
        expect.objectContaining({ vaultPath: "/tmp/reading-wiki" }),
      );
    });

    // Approve and write to Vault
    const approveBtn = screen.getByRole("button", {
      name: /审批并写入 Vault \(2 篇\)/,
    });
    fireEvent.click(approveBtn);
    await waitFor(() => {
      expect(tauriMocks.invoke).toHaveBeenCalledWith(
        "wiki_approve_batch",
        expect.objectContaining({ vaultPath: "/tmp/reading-wiki" }),
      );
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it("closes via Escape key registered through registerOverlayEscape", async () => {
    const onClose = vi.fn();
    render(
      <WikiCompileDialog
        highlights={SAMPLE_HIGHLIGHTS}
        initialVaultPath="/tmp/reading-wiki"
        onClose={onClose}
        onToast={vi.fn()}
      />,
    );

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("compiles highlights and displays errors when compilation fails", async () => {
    tauriMocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "wiki_scan_vault") return EXISTING_PAGES;
      if (cmd === "wiki_list_drafts") return [];
      if (cmd === "wiki_compile_highlights") {
        throw new Error("AI 接口超时");
      }
      return null;
    });

    render(
      <WikiCompileDialog
        highlights={SAMPLE_HIGHLIGHTS}
        initialVaultPath="/tmp/reading-wiki"
        onClose={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    const startBtn = screen.getByRole("button", {
      name: /开始编译 \(2 条高亮\)/,
    });
    fireEvent.click(startBtn);

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText("AI 接口超时")).toBeTruthy();

    // Retry with succeeding mock
    setupDefaultInvokeMocks();
    fireEvent.click(startBtn);
    expect(await screen.findByText("已通过 1/2 条原话逐字核验")).toBeTruthy();
  });

  it("resets batch, tab, tagDraft, and error state when switching Vault directory", async () => {
    setupDefaultInvokeMocks({ savedBatches: [SAMPLE_BATCH] });

    render(
      <WikiCompileDialog
        highlights={SAMPLE_HIGHLIGHTS}
        initialVaultPath="/tmp/reading-wiki"
        onClose={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "恢复上次草稿" }),
    );
    expect(await screen.findByRole("tabpanel")).toBeTruthy();

    // Type an uncommitted tag
    const tagInput = screen.getByLabelText("添加标签") as HTMLInputElement;
    fireEvent.change(tagInput, { target: { value: "unsaved-tag" } });
    expect(tagInput.value).toBe("unsaved-tag");

    // Pick a different vault directory while tagDraft is dirty -> triggers unsaved confirmation
    fireEvent.click(screen.getByRole("button", { name: "更换目录" }));
    expect(
      await screen.findByText(/当前草稿有未保存的改动，确定切换 Vault 目录吗/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "放弃改动" }));

    await waitFor(() => {
      expect(screen.getByText(/\/tmp\/picked-vault/)).toBeTruthy();
      expect(screen.queryByRole("tabpanel")).toBeNull();
      expect(
        screen.getByRole("button", { name: /开始编译 \(2 条高亮\)/ }),
      ).toBeTruthy();
    });
  });

  it("falls back mode to create on unmatched domain or title change and clears tagDraft on tab switch", async () => {
    setupDefaultInvokeMocks({ savedBatches: [SAMPLE_BATCH] });

    render(
      <WikiCompileDialog
        highlights={SAMPLE_HIGHLIGHTS}
        initialVaultPath="/tmp/reading-wiki"
        onClose={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "恢复上次草稿" }),
    );

    // Draft 0 starts in merge mode on domain `systems`
    const mergeBtn = screen.getByRole("button", { name: "并入已有页面" });
    const createBtn = screen.getByRole("button", { name: "新建页面" });
    expect(mergeBtn.getAttribute("aria-pressed")).toBe("true");

    // Change domain to `design` where no existing page matches -> mode falls back to create
    const domainSelect = screen.getByLabelText("领域") as HTMLSelectElement;
    fireEvent.change(domainSelect, { target: { value: "design" } });
    expect(createBtn.getAttribute("aria-pressed")).toBe("true");
    expect(mergeBtn.getAttribute("aria-pressed")).toBe("false");

    // Type pending tag, then switch tabs via ArrowRight -> tagDraft is cleared and tabpanel updates
    const tagInput = screen.getByLabelText("添加标签") as HTMLInputElement;
    fireEvent.change(tagInput, { target: { value: "temp-draft-tag" } });
    expect(tagInput.value).toBe("temp-draft-tag");

    const firstTab = screen.getByRole("tab", {
      name: /分布式共识与 Raft 演进/,
    });
    const secondTab = screen.getByRole("tab", {
      name: /本地优先软件的数据主权/,
    });
    expect(firstTab.getAttribute("aria-controls")).toBe("wiki-draft-panel-0");
    expect(document.getElementById("wiki-draft-panel-0")).toBeTruthy();
    expect(secondTab.getAttribute("aria-controls")).toBeNull();
    fireEvent.keyDown(firstTab, { key: "ArrowRight" });

    expect(secondTab.getAttribute("aria-selected")).toBe("true");
    expect(secondTab.getAttribute("aria-controls")).toBe("wiki-draft-panel-1");
    expect(document.getElementById("wiki-draft-panel-1")).toBeTruthy();
    expect(firstTab.getAttribute("aria-controls")).toBeNull();
    expect((screen.getByLabelText("添加标签") as HTMLInputElement).value).toBe(
      "",
    );
  });

  it("clears stale existingMatch and resets merge mode when renaming a draft with no vault match", async () => {
    // Vault has no existing pages, but restored draft still carries stale merge state
    tauriMocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "wiki_scan_vault") return [];
      if (cmd === "wiki_list_drafts") return [SAMPLE_BATCH];
      if (cmd === "wiki_preview_merge") return null;
      return null;
    });

    render(
      <WikiCompileDialog
        highlights={SAMPLE_HIGHLIGHTS}
        initialVaultPath="/tmp/reading-wiki"
        onClose={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "恢复上次草稿" }),
    );
    const titleInput = screen.getByLabelText("标题") as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "Brand New Concept" } });

    const createBtn = screen.getByRole("button", { name: "新建页面" });
    expect(createBtn.getAttribute("aria-pressed")).toBe("true");
    const pathInput = screen.getByLabelText("路径") as HTMLInputElement;
    expect(pathInput.value).toBe("wiki/systems/brand-new-concept.md");
  });

  it("flushes pending tag input synchronously when saving or approving without prior Enter", async () => {
    setupDefaultInvokeMocks({ savedBatches: [SAMPLE_BATCH] });
    const onClose = vi.fn();

    render(
      <WikiCompileDialog
        highlights={SAMPLE_HIGHLIGHTS}
        initialVaultPath="/tmp/reading-wiki"
        onClose={onClose}
        onToast={vi.fn()}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "恢复上次草稿" }),
    );

    const tagInput = screen.getByLabelText("添加标签") as HTMLInputElement;
    fireEvent.change(tagInput, { target: { value: "PendingTag" } });

    // Click save directly without pressing Enter or firing blur first
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await waitFor(() => {
      expect(tauriMocks.invoke).toHaveBeenCalledWith(
        "wiki_save_draft",
        expect.objectContaining({
          batch: expect.objectContaining({
            drafts: expect.arrayContaining([
              expect.objectContaining({
                id: "d1-raft-consensus",
                tags: expect.arrayContaining(["pendingtag"]),
              }),
            ]),
          }),
        }),
      );
    });

    // Type another pending tag and click Approve directly
    fireEvent.change(screen.getByLabelText("添加标签"), {
      target: { value: "FinalTag" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: /审批并写入 Vault \(2 篇\)/ }),
    );
    await waitFor(() => {
      expect(tauriMocks.invoke).toHaveBeenCalledWith(
        "wiki_approve_batch",
        expect.objectContaining({
          batch: expect.objectContaining({
            drafts: expect.arrayContaining([
              expect.objectContaining({
                id: "d1-raft-consensus",
                tags: expect.arrayContaining(["pendingtag", "finaltag"]),
              }),
            ]),
          }),
        }),
      );
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it("blocks close, Escape, backdrop click, and vault switch during compiling, savingDraft, and approving", async () => {
    let resolveCompile!: (v: WikiDraftBatch) => void;
    let resolveSave!: (v: WikiDraftBatch) => void;
    let resolveApprove!: (v: WikiWriteResult) => void;

    tauriMocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "wiki_scan_vault") return EXISTING_PAGES;
      if (cmd === "wiki_list_drafts") return [];
      if (cmd === "wiki_compile_highlights") {
        return new Promise<WikiDraftBatch>((r) => {
          resolveCompile = r;
        });
      }
      if (cmd === "wiki_preview_merge") return null;
      if (cmd === "wiki_save_draft") {
        return new Promise<WikiDraftBatch>((r) => {
          resolveSave = r;
        });
      }
      if (cmd === "wiki_approve_batch") {
        return new Promise<WikiWriteResult>((r) => {
          resolveApprove = r;
        });
      }
      return null;
    });

    const onClose = vi.fn();
    const { container } = render(
      <WikiCompileDialog
        highlights={SAMPLE_HIGHLIGHTS}
        initialVaultPath="/tmp/reading-wiki"
        onClose={onClose}
        onToast={vi.fn()}
      />,
    );

    const assertBlocked = () => {
      const closeBtn = screen.getByRole("button", {
        name: "关闭",
      }) as HTMLButtonElement;
      const folderBtn = screen.getByRole("button", {
        name: "更换目录",
      }) as HTMLButtonElement;
      expect(closeBtn.disabled).toBe(true);
      expect(folderBtn.disabled).toBe(true);

      fireEvent.click(closeBtn);
      const backdrop = container.querySelector(
        ".wiki-compile-backdrop",
      ) as HTMLElement;
      fireEvent.mouseDown(backdrop);
      fireEvent.mouseUp(backdrop);
      fireEvent.click(backdrop);
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(onClose).not.toHaveBeenCalled();
    };

    // 1. compiling
    fireEvent.click(
      screen.getByRole("button", { name: /开始编译 \(2 条高亮\)/ }),
    );
    await waitFor(() => {
      expect(
        (screen.getByRole("button", { name: "关闭" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);
    });
    assertBlocked();

    await act(async () => {
      resolveCompile(SAMPLE_BATCH);
    });
    expect(await screen.findByRole("tabpanel")).toBeTruthy();

    // 2. savingDraft
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await waitFor(() => {
      expect(
        (screen.getByRole("button", { name: "关闭" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);
    });
    assertBlocked();

    await act(async () => {
      resolveSave(SAMPLE_BATCH);
    });
    await waitFor(() => {
      expect(
        (screen.getByRole("button", { name: "关闭" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    });

    // 3. approving
    fireEvent.click(
      screen.getByRole("button", { name: /审批并写入 Vault \(2 篇\)/ }),
    );
    await waitFor(() => {
      expect(
        (screen.getByRole("button", { name: "关闭" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);
    });
    assertBlocked();

    await act(async () => {
      resolveApprove({
        batchId: SAMPLE_BATCH.batchId,
        writtenPaths: ["wiki/systems/raft-consensus.md"],
        backupPaths: [],
        indexUpdated: true,
        sourcesUpdated: true,
      });
    });
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it("prompts for confirmation when closing with unsaved edits and supports cancel, save-and-close, and discard", async () => {
    setupDefaultInvokeMocks({ savedBatches: [SAMPLE_BATCH] });
    const onClose = vi.fn();

    render(
      <WikiCompileDialog
        highlights={SAMPLE_HIGHLIGHTS}
        initialVaultPath="/tmp/reading-wiki"
        onClose={onClose}
        onToast={vi.fn()}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "恢复上次草稿" }),
    );
    const titleInput = (await screen.findByLabelText(
      "标题",
    )) as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "Edited Title" } });

    // Attempt to close -> confirmation appears, dialog stays open
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(
      await screen.findByText(/当前草稿有未保存的改动，确定关闭吗/),
    ).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    // Cancel keeps editing state intact
    fireEvent.click(screen.getByRole("button", { name: "继续编辑" }));
    expect(screen.queryByText(/当前草稿有未保存的改动，确定关闭吗/)).toBeNull();
    expect(titleInput.value).toBe("Edited Title");

    // Trigger close again -> Save draft & continue saves then closes
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "保存草稿并继续" }),
    );
    await waitFor(() => {
      expect(tauriMocks.invoke).toHaveBeenCalledWith(
        "wiki_save_draft",
        expect.objectContaining({ vaultPath: "/tmp/reading-wiki" }),
      );
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it("shows an explicit empty state with recompile button when batch.drafts is empty", async () => {
    const emptyBatch: WikiDraftBatch = {
      ...SAMPLE_BATCH,
      drafts: [],
    };
    let compileCalls = 0;
    tauriMocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "wiki_scan_vault") return EXISTING_PAGES;
      if (cmd === "wiki_list_drafts") return [];
      if (cmd === "wiki_compile_highlights") {
        compileCalls += 1;
        return compileCalls === 1 ? emptyBatch : SAMPLE_BATCH;
      }
      return null;
    });

    render(
      <WikiCompileDialog
        highlights={SAMPLE_HIGHLIGHTS}
        initialVaultPath="/tmp/reading-wiki"
        onClose={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /开始编译 \(2 条高亮\)/ }),
    );
    expect(await screen.findByText("本次编译未生成可用草稿")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "重新编译" }));
    expect(await screen.findByRole("tabpanel")).toBeTruthy();
  });

  it("surfaces wiki_scan_vault, wiki_list_drafts, and wiki_preview_merge errors via errorText with retry buttons", async () => {
    let scanShouldFail = true;
    let previewShouldFail = true;

    tauriMocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "wiki_scan_vault") {
        if (scanShouldFail) {
          throw { code: "wikiVaultNotFound", detail: "/tmp/reading-wiki" };
        }
        return EXISTING_PAGES;
      }
      if (cmd === "wiki_list_drafts") return [SAMPLE_BATCH];
      if (cmd === "wiki_preview_merge") {
        if (previewShouldFail) {
          throw { code: "wikiPreviewMergeFailed", detail: "io timeout" };
        }
        return {
          relativePath: "wiki/systems/raft-consensus.md",
          targetExists: true,
          existingLineCount: 10,
          newLineCount: 20,
          addedQuoteCount: 1,
          summary: "Preview loaded",
          renderedMarkdown: "# ok",
        } satisfies WikiMergePreview;
      }
      return null;
    });

    render(
      <WikiCompileDialog
        highlights={SAMPLE_HIGHLIGHTS}
        initialVaultPath="/tmp/reading-wiki"
        onClose={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    // Scan error banner appears with localized errorText and Retry button
    expect(
      await screen.findByText(/Vault 目录不存在：\/tmp\/reading-wiki/),
    ).toBeTruthy();

    scanShouldFail = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => {
      expect(
        screen.queryByText(/Vault 目录不存在：\/tmp\/reading-wiki/),
      ).toBeNull();
    });

    // Restore batch -> preview fails -> inline error banner with Retry appears
    fireEvent.click(
      await screen.findByRole("button", { name: "恢复上次草稿" }),
    );
    expect(
      await screen.findByText(/生成合并预览失败：io timeout/),
    ).toBeTruthy();

    previewShouldFail = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("Preview loaded")).toBeTruthy();
  });

  it("renders WikiCompileDialog and HighlightsView entry cleanly in English and Japanese without hardcoded Chinese or raw batchId", async () => {
    setupDefaultInvokeMocks({ savedBatches: [SAMPLE_BATCH] });

    for (const [lang, expectedTitle, expectedRestore] of [
      ["en", "Compile Highlights to Wiki", "Restore draft"],
      ["ja", "ハイライトを Wiki にコンパイル", "前回の下書きを復元"],
    ] as const) {
      await i18n.changeLanguage(lang);
      const { container, unmount } = render(
        <WikiCompileDialog
          highlights={SAMPLE_HIGHLIGHTS}
          initialVaultPath="/tmp/reading-wiki"
          onClose={vi.fn()}
          onToast={vi.fn()}
        />,
      );

      expect(screen.getByText(expectedTitle)).toBeTruthy();
      expect(
        await screen.findByRole("button", { name: expectedRestore }),
      ).toBeTruthy();

      const text = container.textContent ?? "";
      expect(text).not.toContain(SAMPLE_BATCH.batchId);
      expect(text).not.toContain("SQLite");
      expect(text).not.toContain(".drafts");
      if (lang === "en") {
        expect(text).not.toMatch(/[\u4e00-\u9fff]/);
      }
      unmount();
    }
  });

  it("moves a quote to another draft, auto-discards emptied source, supports View target page and Undo, and submits updated batch", async () => {
    setupDefaultInvokeMocks({ savedBatches: [SAMPLE_BATCH] });
    const onClose = vi.fn();

    render(
      <WikiCompileDialog
        highlights={SAMPLE_HIGHLIGHTS}
        initialVaultPath="/tmp/reading-wiki"
        onClose={onClose}
        onToast={vi.fn()}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "恢复上次草稿" }),
    );

    // Open quote menu on Draft 0's only quote
    const trigger = await screen.findByRole("button", {
      name: /调度引文：/,
    });
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("menu", { name: "引文调度操作" })).toBeTruthy();

    // Pressing Escape closes the menu only — dialog stays open without unsaved prompt
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(screen.queryByRole("menu", { name: "引文调度操作" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Re-open menu and move quote to Draft 1
    fireEvent.click(trigger);
    fireEvent.click(
      screen.getByRole("menuitem", { name: /本地优先软件的数据主权/ }),
    );

    // Source draft is now empty -> auto-discarded notice & undo banner appear
    expect(
      screen.getByText("已将 1 条引文移至「本地优先软件的数据主权」"),
    ).toBeTruthy();
    expect(screen.getByText("本页已无保留引文，已自动标为弃用")).toBeTruthy();
    expect(
      screen.getByRole("tab", { name: /分布式共识与 Raft 演进/ }).className,
    ).toContain("discarded");
    expect(
      screen.getByRole("button", { name: /审批并写入 Vault \(1 篇\)/ }),
    ).toBeTruthy();

    // Click "查看目标页" -> switches to Draft 1 with 2 verified quotes
    fireEvent.click(screen.getByRole("button", { name: "查看目标页" }));
    expect(screen.getByText("已通过 2/2 条原话逐字核验")).toBeTruthy();

    // Click "撤销" -> restores original batch and returns to Draft 0
    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    expect(screen.getByText("已通过 1/2 条原话逐字核验")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /审批并写入 Vault \(2 篇\)/ }),
    ).toBeTruthy();

    // Move again and save draft -> wiki_save_draft receives updated quotes
    fireEvent.click(screen.getByRole("button", { name: /调度引文：/ }));
    fireEvent.click(
      screen.getByRole("menuitem", { name: /本地优先软件的数据主权/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await waitFor(() => {
      expect(tauriMocks.invoke).toHaveBeenCalledWith(
        "wiki_save_draft",
        expect.objectContaining({
          batch: expect.objectContaining({
            drafts: expect.arrayContaining([
              expect.objectContaining({
                id: "d1-raft-consensus",
                keep: false,
                quotes: [],
              }),
              expect.objectContaining({
                id: "d2-local-first-sovereignty",
                verifiedCount: 2,
              }),
            ]),
          }),
        }),
      );
    });
  });

  it("merges a quote into an existing vault page with search filter when > 6 pages exist, and supports splitting and removing", async () => {
    const manyExistingPages: WikiExistingPage[] = [
      ...EXISTING_PAGES,
      ...Array.from({ length: 7 }, (_, idx) => ({
        relativePath: `wiki/design/topic-${idx + 1}.md`,
        title: `设计规范 ${idx + 1}`,
        domain: "design",
        slug: `topic-${idx + 1}`,
        tags: ["design"],
        sources: [],
        updated: "2026-12-20",
        excerpt: "",
        lineCount: 15,
      })),
    ];

    tauriMocks.invoke.mockImplementation(
      async (cmd: string, args?: unknown) => {
        if (cmd === "wiki_scan_vault") return manyExistingPages;
        if (cmd === "wiki_list_drafts") return [SAMPLE_BATCH];
        if (cmd === "wiki_preview_merge") {
          const draft = (args as { draft: WikiDraftBatch["drafts"][0] }).draft;
          return {
            relativePath: `wiki/${draft.domain}/${draft.slug}.md`,
            targetExists: draft.mode === "merge",
            existingLineCount: 15,
            newLineCount: 22,
            addedQuoteCount: draft.quotes.length,
            summary: `Preview for ${draft.slug}`,
            renderedMarkdown: "# ok",
          } satisfies WikiMergePreview;
        }
        return null;
      },
    );

    render(
      <WikiCompileDialog
        highlights={SAMPLE_HIGHLIGHTS}
        initialVaultPath="/tmp/reading-wiki"
        onClose={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "恢复上次草稿" }),
    );

    // Open menu on Draft 0's quote -> > 6 routable existing pages shows search input
    fireEvent.click(await screen.findByRole("button", { name: /调度引文：/ }));
    const searchInput = screen.getByLabelText(
      "搜索已有知识库页面",
    ) as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "设计规范 7" } });
    fireEvent.click(screen.getByRole("menuitem", { name: /设计规范 7/ }));

    expect(
      screen.getByText("已将 1 条引文并入已有页「设计规范 7」"),
    ).toBeTruthy();

    // Jump to newly created merge draft and verify wiki_preview_merge is triggered
    fireEvent.click(screen.getByRole("button", { name: "查看目标页" }));
    expect(await screen.findByText("Preview for topic-7")).toBeTruthy();

    // Split that quote into a new draft
    fireEvent.click(screen.getByRole("button", { name: /调度引文：/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "拆分为新草稿" }));
    expect(
      screen.getByText(/已将 1 条引文拆分为新草稿「设计规范 7（拆分）」/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看目标页" }));

    // Remove the quote from the split draft
    fireEvent.click(screen.getByRole("button", { name: /调度引文：/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "移出本页" }));
    expect(screen.getByText("已将 1 条引文移出本页")).toBeTruthy();
    expect(screen.getByText("本页已无保留引文，已自动标为弃用")).toBeTruthy();
  });

  it("keeps quote menu search outside role=menu, supports Arrow/Home/End navigation, and restores focus on Escape", async () => {
    const manyExisting: WikiExistingPage[] = Array.from(
      { length: 8 },
      (_, idx) => ({
        slug: `page-${idx + 1}`,
        title: `页面 ${idx + 1}`,
        domain: "systems",
        tags: [],
        sources: [],
        updated: "2026-04-01",
        relativePath: `wiki/systems/page-${idx + 1}.md`,
        excerpt: "",
        lineCount: 10,
      }),
    );
    tauriMocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "wiki_scan_vault") return manyExisting;
      if (cmd === "wiki_list_drafts") return [SAMPLE_BATCH];
      if (cmd === "wiki_preview_merge") return null;
      return null;
    });

    render(
      <WikiCompileDialog
        highlights={SAMPLE_HIGHLIGHTS}
        initialVaultPath="/tmp/reading-wiki"
        onClose={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "恢复上次草稿" }),
    );

    const trigger = await screen.findByRole("button", { name: /调度引文：/ });
    trigger.focus();
    fireEvent.click(trigger);

    const menu = screen.getByRole("menu");
    const searchInput = screen.getByLabelText("搜索已有知识库页面");
    expect(menu.contains(searchInput)).toBe(false);
    expect(menu.querySelectorAll('[role="separator"]').length).toBeGreaterThan(
      0,
    );

    const items = screen.getAllByRole("menuitem");
    expect(document.activeElement).toBe(items[0]);

    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(items[items.length - 1]);
    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(items[0]);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

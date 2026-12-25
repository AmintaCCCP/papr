// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import TriageCriteriaDialog, {
  MAX_SCOPE_OVERRIDE_CHARS,
  type ResolvedTriagePrompt,
  type TriageCriteriaConfig,
} from "./TriageCriteriaDialog";

const invokeMock = vi.hoisted(() =>
  vi.fn<
    (cmd: string, args?: { config?: TriageCriteriaConfig }) => Promise<unknown>
  >(async () => undefined),
);
const listFoldersMock = vi.hoisted(() => vi.fn());
const listFeedsMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listFolders: listFoldersMock,
    listFeeds: listFeedsMock,
    setSetting: vi.fn(async () => undefined),
    refreshTray: vi.fn(async () => undefined),
  };
});

const savedConfig: TriageCriteriaConfig = {
  version: 1,
  baseRulesVersion: "v1",
  readerProfile: "## 关注方向\n- SQLite 与存储引擎",
  folderOverrides: { "1": "保留架构深挖" },
  feedOverrides: { "10": "作者长文放宽" },
  revote: { enabled: true, boundaryMargin: 1.0, maxExtraVotes: 2 },
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderDialog(qc?: QueryClient) {
  const client =
    qc ??
    new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
  const onClose = vi.fn();
  const utils = render(
    <QueryClientProvider client={client}>
      <TriageCriteriaDialog onClose={onClose} />
    </QueryClientProvider>,
  );
  return { ...utils, qc: client, onClose };
}

beforeEach(async () => {
  await i18n.changeLanguage("zh");
  invokeMock.mockReset();
  listFoldersMock.mockReset();
  listFeedsMock.mockReset();
  listFoldersMock.mockResolvedValue([
    { id: 1, name: "系统架构", sortOrder: 0 },
  ]);
  listFeedsMock.mockResolvedValue([
    {
      id: 10,
      title: "Ink & Switch",
      folderId: 1,
      url: "https://example.com/10",
    },
    {
      id: 11,
      title: "Rust Blog",
      folderId: 1,
      url: "https://example.com/11",
    },
  ]);
});

afterEach(() => {
  cleanup();
});

describe("TriageCriteriaDialog", () => {
  it("disables save until config hydrates and shows retry on load error", async () => {
    const load = deferred<TriageCriteriaConfig>();
    invokeMock.mockImplementationOnce(() => load.promise);

    const { getByText, getByRole } = renderDialog();
    const saveBtn = getByRole("button", { name: "保存配置" });
    expect((saveBtn as HTMLButtonElement).disabled).toBe(true);
    expect(getByText("正在加载分诊标准与读者画像…")).toBeTruthy();

    load.reject(new Error("boom"));
    await waitFor(() => expect(getByText("重试")).toBeTruthy());
    expect((saveBtn as HTMLButtonElement).disabled).toBe(true);

    invokeMock.mockResolvedValueOnce(savedConfig);
    fireEvent.click(getByText("重试"));
    await waitFor(() =>
      expect(
        (getByRole("button", { name: "保存配置" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
  });

  it("updates query cache on save so reopening does not show stale config", async () => {
    invokeMock.mockImplementation(
      async (cmd: string, args?: { config?: TriageCriteriaConfig }) => {
        if (cmd === "triage_criteria_get_config") return savedConfig;
        if (cmd === "triage_criteria_save_config") return args?.config;
        throw new Error(`unexpected cmd: ${cmd}`);
      },
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    const { getByLabelText, getByRole, onClose } = renderDialog(qc);
    const editor = (await waitFor(() =>
      getByLabelText("全局读者画像 Markdown 编辑器"),
    )) as HTMLTextAreaElement;
    expect(editor.value).toBe(savedConfig.readerProfile);

    fireEvent.change(editor, {
      target: { value: "## 关注方向\n- 编译器与分布式" },
    });
    fireEvent.click(getByRole("button", { name: "保存配置" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

    const cached = qc.getQueryData<TriageCriteriaConfig>([
      "triage-criteria-config",
    ]);
    expect(cached?.readerProfile).toBe("## 关注方向\n- 编译器与分布式");
  });

  it("ignores stale preview responses and clears preview when switching tabs", async () => {
    const first = deferred<ResolvedTriagePrompt>();
    const second = deferred<ResolvedTriagePrompt>();
    let previewCalls = 0;

    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "triage_criteria_get_config")
        return Promise.resolve(savedConfig);
      if (cmd === "triage_criteria_preview_prompt") {
        previewCalls += 1;
        return previewCalls === 1 ? first.promise : second.promise;
      }
      throw new Error(`unexpected cmd: ${cmd}`);
    });

    const { getByRole, getByText, queryByText } = renderDialog();
    await waitFor(() => getByRole("button", { name: "预览生效提示词" }));

    fireEvent.click(getByRole("button", { name: "预览生效提示词" }));
    fireEvent.click(getByRole("button", { name: "预览生效提示词" }));

    second.resolve({
      systemPrompt: "NEW_PROMPT",
      charCount: 10,
      activeLayers: ["base"],
      precedenceNote: "",
    });
    await waitFor(() => expect(getByText("NEW_PROMPT")).toBeTruthy());

    first.resolve({
      systemPrompt: "STALE_PROMPT",
      charCount: 12,
      activeLayers: ["base"],
      precedenceNote: "",
    });
    await waitFor(() => expect(queryByText("STALE_PROMPT")).toBeNull());

    fireEvent.click(getByRole("button", { name: /文件夹覆盖/ }));
    expect(queryByText("NEW_PROMPT")).toBeNull();
  });

  it("preserves existing reader profile when generated draft is empty or edited concurrently", async () => {
    const gen = deferred<{
      draft: string;
      starredCount: number;
      highlightCount: number;
      feedCount: number;
      mergedWithExisting: boolean;
    }>();

    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "triage_criteria_get_config")
        return Promise.resolve(savedConfig);
      if (cmd === "triage_criteria_generate_profile_draft") return gen.promise;
      throw new Error(`unexpected cmd: ${cmd}`);
    });

    const { getByLabelText, getByRole, getByText } = renderDialog();
    const editor = (await waitFor(() =>
      getByLabelText("全局读者画像 Markdown 编辑器"),
    )) as HTMLTextAreaElement;

    fireEvent.click(getByRole("button", { name: "从阅读足迹生成草稿" }));
    gen.resolve({
      draft: "   ",
      starredCount: 1,
      highlightCount: 0,
      feedCount: 2,
      mergedWithExisting: true,
    });
    await waitFor(() =>
      expect(getByText("生成的草稿为空，已保留当前读者画像内容")).toBeTruthy(),
    );
    expect(editor.value).toBe(savedConfig.readerProfile);

    // Concurrent edit while draft is in flight must not be clobbered.
    const gen2 = deferred<{
      draft: string;
      starredCount: number;
      highlightCount: number;
      feedCount: number;
      mergedWithExisting: boolean;
    }>();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "triage_criteria_get_config")
        return Promise.resolve(savedConfig);
      if (cmd === "triage_criteria_generate_profile_draft") return gen2.promise;
      throw new Error(`unexpected cmd: ${cmd}`);
    });

    fireEvent.click(getByRole("button", { name: "从阅读足迹生成草稿" }));
    fireEvent.change(editor, { target: { value: "## 关注方向\n- 手动修改" } });
    gen2.resolve({
      draft: "## 关注方向\n- 覆盖草稿",
      starredCount: 1,
      highlightCount: 0,
      feedCount: 2,
      mergedWithExisting: true,
    });
    await waitFor(() =>
      expect(getByText("生成期间内容已变更，已保留你的当前编辑")).toBeTruthy(),
    );
    expect(editor.value).toBe("## 关注方向\n- 手动修改");
  });

  it("updates feed selection when search narrows results and handles zero matches", async () => {
    invokeMock.mockResolvedValue(savedConfig);
    const { getByLabelText, getByRole, getByText, queryByLabelText } =
      renderDialog();
    await waitFor(() => getByRole("button", { name: /订阅源覆盖/ }));

    fireEvent.click(getByRole("button", { name: /订阅源覆盖/ }));
    const search = getByLabelText("筛选订阅源");
    const select = getByLabelText("选择订阅源") as HTMLSelectElement;

    fireEvent.change(search, { target: { value: "rust" } });
    await waitFor(() => expect(select.value).toBe("11"));

    fireEvent.change(search, { target: { value: "no-such-feed" } });
    await waitFor(() => expect(getByText("未找到匹配的订阅源。")).toBeTruthy());
    expect(queryByLabelText("订阅源覆盖判据")).toBeNull();
  });

  it("hides clear override and disables preview when filteredFeeds is empty", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "triage_criteria_get_config") return savedConfig;
      if (cmd === "triage_criteria_preview_prompt") {
        return {
          systemPrompt: "FEED_PREVIEW",
          charCount: 12,
          activeLayers: ["base", "feed"],
          precedenceNote: "",
        };
      }
      throw new Error(`unexpected cmd: ${cmd}`);
    });

    const { getByLabelText, getByRole, queryByRole, getByText, queryByText } =
      renderDialog();
    await waitFor(() => getByRole("button", { name: /订阅源覆盖/ }));
    fireEvent.click(getByRole("button", { name: /订阅源覆盖/ }));

    // Initially feed 10 is selected and has an override configured.
    expect(getByRole("button", { name: "清空此覆盖" })).toBeTruthy();
    const previewBtn = getByRole("button", {
      name: "预览生效提示词",
    }) as HTMLButtonElement;
    expect(previewBtn.disabled).toBe(false);

    fireEvent.click(previewBtn);
    await waitFor(() => expect(getByText("FEED_PREVIEW")).toBeTruthy());

    // Filtering to zero matches must hide stale clear button, disable preview, and clear preview panel.
    fireEvent.change(getByLabelText("筛选订阅源"), {
      target: { value: "no-such-feed" },
    });
    await waitFor(() => expect(getByText("未找到匹配的订阅源。")).toBeTruthy());
    expect(queryByRole("button", { name: "清空此覆盖" })).toBeNull();
    expect(previewBtn.disabled).toBe(true);
    expect(queryByText("FEED_PREVIEW")).toBeNull();
  });

  it("does not clear preview on profile tab when feeds load initially", async () => {
    const feedsDeferred =
      deferred<
        Array<{ id: number; title: string; folderId: number; url: string }>
      >();
    listFeedsMock.mockReturnValueOnce(feedsDeferred.promise);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "triage_criteria_get_config") return savedConfig;
      if (cmd === "triage_criteria_preview_prompt") {
        return {
          systemPrompt: "PROFILE_PREVIEW",
          charCount: 15,
          activeLayers: ["base", "profile"],
          precedenceNote: "",
        };
      }
      throw new Error(`unexpected cmd: ${cmd}`);
    });

    const { getByRole, getByText } = renderDialog();
    await waitFor(() => getByRole("button", { name: "预览生效提示词" }));
    fireEvent.click(getByRole("button", { name: "预览生效提示词" }));
    await waitFor(() => expect(getByText("PROFILE_PREVIEW")).toBeTruthy());

    feedsDeferred.resolve([
      {
        id: 10,
        title: "Ink & Switch",
        folderId: 1,
        url: "https://example.com/10",
      },
    ]);
    await waitFor(() => expect(listFeedsMock).toHaveBeenCalled());
    // Preview on the profile tab must stay open when feeds arrive.
    expect(getByText("PROFILE_PREVIEW")).toBeTruthy();
  });

  it("renders English strings without raw i18n keys and sets modal overlay stacking", async () => {
    await i18n.changeLanguage("en");
    invokeMock.mockResolvedValue(savedConfig);
    const { container, baseElement, getByRole, getByLabelText } =
      renderDialog();

    expect(container.querySelector(".modal-backdrop")).toBeNull();
    const backdrop = baseElement.querySelector(
      ".modal-backdrop",
    ) as HTMLElement;
    expect(backdrop).toBeTruthy();
    expect(backdrop.parentElement).toBe(document.body);
    expect(backdrop.getAttribute("data-papr-overlay")).toBe("modal");
    expect(backdrop.style.zIndex).toBe("160");

    await waitFor(() =>
      expect(
        getByLabelText("Global reader profile Markdown editor"),
      ).toBeTruthy(),
    );
    expect(getByRole("button", { name: "Save criteria" })).toBeTruthy();
    expect(getByRole("button", { name: "Reset defaults" })).toBeTruthy();
    expect(getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(backdrop.textContent).not.toContain("triage.criteria.");
  });

  it("edits, truncates, and clears folder and feed overrides and removes empty keys on save", async () => {
    let savedPayload: TriageCriteriaConfig | undefined;
    invokeMock.mockImplementation(
      async (cmd: string, args?: { config?: TriageCriteriaConfig }) => {
        if (cmd === "triage_criteria_get_config") return savedConfig;
        if (cmd === "triage_criteria_save_config") {
          savedPayload = args?.config;
          return args?.config;
        }
        throw new Error(`unexpected cmd: ${cmd}`);
      },
    );

    const { getByLabelText, getByRole, getByText, queryByRole, onClose } =
      renderDialog();
    await waitFor(() => getByRole("button", { name: /文件夹覆盖/ }));

    // Folder tab: edit beyond MAX_SCOPE_OVERRIDE_CHARS, verify truncation and char count, then clear.
    fireEvent.click(getByRole("button", { name: /文件夹覆盖/ }));
    const folderEditor = getByLabelText(
      "文件夹覆盖判据",
    ) as HTMLTextAreaElement;
    expect(folderEditor.value).toBe("保留架构深挖");

    const longRule = "a".repeat(MAX_SCOPE_OVERRIDE_CHARS + 50);
    fireEvent.change(folderEditor, { target: { value: longRule } });
    expect(folderEditor.value.length).toBe(MAX_SCOPE_OVERRIDE_CHARS);
    expect(
      getByText(
        i18n.t("triage.criteria.charCount", {
          count: MAX_SCOPE_OVERRIDE_CHARS,
          max: MAX_SCOPE_OVERRIDE_CHARS,
        }),
      ),
    ).toBeTruthy();

    fireEvent.click(getByRole("button", { name: "清空此覆盖" }));
    expect(folderEditor.value).toBe("");
    expect(queryByRole("button", { name: "清空此覆盖" })).toBeNull();

    // Feed tab: edit feed 10 with whitespace-only to delete key, and edit feed 11 with a truncated value.
    fireEvent.click(getByRole("button", { name: /订阅源覆盖/ }));
    const feedSelect = getByLabelText("选择订阅源") as HTMLSelectElement;
    const feedEditor = getByLabelText("订阅源覆盖判据") as HTMLTextAreaElement;
    expect(feedEditor.value).toBe("作者长文放宽");

    fireEvent.change(feedEditor, { target: { value: "   " } });
    expect(feedEditor.value).toBe("");

    fireEvent.change(feedSelect, { target: { value: "11" } });
    fireEvent.change(feedEditor, {
      target: { value: "b".repeat(MAX_SCOPE_OVERRIDE_CHARS + 10) },
    });
    expect(feedEditor.value.length).toBe(MAX_SCOPE_OVERRIDE_CHARS);

    fireEvent.click(getByRole("button", { name: "保存配置" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

    expect(savedPayload?.folderOverrides).toEqual({});
    expect(savedPayload?.feedOverrides).toEqual({
      "11": "b".repeat(MAX_SCOPE_OVERRIDE_CHARS),
    });
  });

  it("resets preview panel when switching selected folder or feed and passes scope ids", async () => {
    listFoldersMock.mockResolvedValue([
      { id: 1, name: "系统架构", sortOrder: 0 },
      { id: 2, name: "编程语言", sortOrder: 1 },
    ]);
    const previewArgs: Array<Record<string, unknown> | undefined> = [];
    invokeMock.mockImplementation(
      async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === "triage_criteria_get_config") return savedConfig;
        if (cmd === "triage_criteria_preview_prompt") {
          previewArgs.push(args);
          return {
            systemPrompt: `PREVIEW_${args?.folderId ?? "null"}_${args?.feedId ?? "null"}`,
            charCount: 16,
            activeLayers: ["base"],
            precedenceNote: "",
          };
        }
        throw new Error(`unexpected cmd: ${cmd}`);
      },
    );

    const { getByLabelText, getByRole, getByText, queryByText } =
      renderDialog();
    await waitFor(() => getByRole("button", { name: /文件夹覆盖/ }));

    fireEvent.click(getByRole("button", { name: /文件夹覆盖/ }));
    fireEvent.click(getByRole("button", { name: "预览生效提示词" }));
    await waitFor(() => expect(getByText("PREVIEW_1_null")).toBeTruthy());

    fireEvent.change(getByLabelText("选择文件夹"), { target: { value: "2" } });
    expect(queryByText("PREVIEW_1_null")).toBeNull();

    fireEvent.click(getByRole("button", { name: /订阅源覆盖/ }));
    fireEvent.click(getByRole("button", { name: "预览生效提示词" }));
    await waitFor(() => expect(getByText("PREVIEW_null_10")).toBeTruthy());

    fireEvent.change(getByLabelText("选择订阅源"), { target: { value: "11" } });
    expect(queryByText("PREVIEW_null_10")).toBeNull();

    expect(previewArgs[0]).toMatchObject({ folderId: 1, feedId: null });
    expect(previewArgs[1]).toMatchObject({ folderId: null, feedId: 10 });
  });

  it("renders empty-state cards when folders or feeds lists are empty", async () => {
    listFoldersMock.mockResolvedValue([]);
    listFeedsMock.mockResolvedValue([]);
    invokeMock.mockResolvedValue(savedConfig);

    const { getByRole, getByText, queryByLabelText } = renderDialog();
    await waitFor(() => getByRole("button", { name: /文件夹覆盖/ }));

    fireEvent.click(getByRole("button", { name: /文件夹覆盖/ }));
    expect(getByText(i18n.t("triage.criteria.foldersEmpty"))).toBeTruthy();
    expect(queryByLabelText("选择文件夹")).toBeNull();

    fireEvent.click(getByRole("button", { name: /订阅源覆盖/ }));
    expect(getByText(i18n.t("triage.criteria.feedsEmpty"))).toBeTruthy();
    expect(queryByLabelText("选择订阅源")).toBeNull();
  });

  it("protects unsaved edits on cancel, close button, Escape, and backdrop click", async () => {
    invokeMock.mockResolvedValue(savedConfig);
    const { baseElement, getByLabelText, getByRole, queryByRole, onClose } =
      renderDialog();
    const editor = (await waitFor(() =>
      getByLabelText("全局读者画像 Markdown 编辑器"),
    )) as HTMLTextAreaElement;

    // Clean state closes immediately on cancel.
    fireEvent.click(getByRole("button", { name: "取消" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(queryByRole("alertdialog")).toBeNull();
    onClose.mockClear();

    // Dirty state opens ConfirmDialog on cancel, close, Escape, and backdrop.
    fireEvent.change(editor, {
      target: { value: "## 关注方向\n- 未保存修改" },
    });

    fireEvent.click(getByRole("button", { name: "取消" }));
    expect(onClose).not.toHaveBeenCalled();
    const cancelDialog = getByRole("alertdialog");
    const keepEditingBtn = Array.from(
      cancelDialog.querySelectorAll("button"),
    ).find((b) => b.textContent === i18n.t("common.cancel"));
    expect(keepEditingBtn).toBeTruthy();
    fireEvent.click(keepEditingBtn!);
    expect(queryByRole("alertdialog")).toBeNull();
    expect(editor.value).toBe("## 关注方向\n- 未保存修改");

    // Close icon button
    fireEvent.click(getByRole("button", { name: "关闭" }));
    expect(getByRole("alertdialog")).toBeTruthy();
    fireEvent.click(
      Array.from(getByRole("alertdialog").querySelectorAll("button")).find(
        (b) => b.textContent === i18n.t("common.cancel"),
      )!,
    );

    // Escape key
    fireEvent.keyDown(window, { key: "Escape" });
    expect(getByRole("alertdialog")).toBeTruthy();
    fireEvent.click(
      Array.from(getByRole("alertdialog").querySelectorAll("button")).find(
        (b) => b.textContent === i18n.t("common.cancel"),
      )!,
    );

    // Backdrop click
    const backdrop = baseElement.querySelector(
      ".modal-backdrop",
    ) as HTMLElement;
    fireEvent.mouseDown(backdrop);
    fireEvent.mouseUp(backdrop);
    fireEvent.click(backdrop);
    const discardDialog = getByRole("alertdialog");
    const discardBtn = Array.from(
      discardDialog.querySelectorAll("button"),
    ).find((b) => b.textContent?.includes("放弃修改"));
    expect(discardBtn).toBeTruthy();
    fireEvent.click(discardBtn!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("confirms reset defaults and displays draftNote across tabs", async () => {
    invokeMock.mockResolvedValue(savedConfig);
    const { getByRole, queryByRole } = renderDialog();
    await waitFor(() => getByRole("button", { name: /文件夹覆盖/ }));

    // Switch to folders tab and trigger reset defaults.
    const resetLabel = i18n.t("triage.criteria.resetDefaults");
    fireEvent.click(getByRole("button", { name: /文件夹覆盖/ }));
    fireEvent.click(getByRole("button", { name: resetLabel }));

    const confirmDialog = getByRole("alertdialog");
    expect(confirmDialog).toBeTruthy();

    // Cancel keeps current folder override intact.
    fireEvent.click(
      Array.from(confirmDialog.querySelectorAll("button")).find(
        (b) => b.textContent === i18n.t("common.cancel"),
      )!,
    );
    expect(queryByRole("alertdialog")).toBeNull();
    expect(getByRole("button", { name: "清空此覆盖" })).toBeTruthy();

    // Confirm resets defaults and shows draftNote right on the folders tab.
    fireEvent.click(getByRole("button", { name: resetLabel }));
    const confirmDialog2 = getByRole("alertdialog");
    const confirmResetBtn = Array.from(
      confirmDialog2.querySelectorAll("button"),
    ).find((b) => b.textContent === resetLabel);
    expect(confirmResetBtn).toBeTruthy();
    fireEvent.click(confirmResetBtn!);

    await waitFor(() => {
      expect(getByRole("status").textContent).toContain("已恢复默认配置");
      expect(queryByRole("button", { name: "清空此覆盖" })).toBeNull();
    });
  });

  it("distinguishes loading and error with retry on folders and feeds tabs", async () => {
    const foldersDeferred =
      deferred<Array<{ id: number; name: string; sortOrder: number }>>();
    const feedsDeferred =
      deferred<
        Array<{ id: number; title: string; folderId: number; url: string }>
      >();
    listFoldersMock.mockReturnValueOnce(foldersDeferred.promise);
    listFeedsMock.mockReturnValueOnce(feedsDeferred.promise);
    invokeMock.mockResolvedValue(savedConfig);

    const { getByRole, getByLabelText, getByText, queryByText } =
      renderDialog();
    await waitFor(() => getByRole("button", { name: /文件夹覆盖/ }));

    // Folders loading state must not show empty state.
    fireEvent.click(getByRole("button", { name: /文件夹覆盖/ }));
    expect(queryByText(i18n.t("triage.criteria.foldersEmpty"))).toBeNull();
    expect(getByText(i18n.t("common.loading"))).toBeTruthy();

    // Folders error state renders alert + retry button.
    foldersDeferred.reject(new Error("folders failed"));
    const folderAlert = await waitFor(() => getByRole("alert"));
    expect(folderAlert).toBeTruthy();
    listFoldersMock.mockResolvedValueOnce([
      { id: 1, name: "系统架构", sortOrder: 0 },
    ]);
    fireEvent.click(getByRole("button", { name: "重试" }));
    await waitFor(() => expect(getByLabelText("选择文件夹")).toBeTruthy());

    // Feeds loading state must not show empty state.
    fireEvent.click(getByRole("button", { name: /订阅源覆盖/ }));
    expect(queryByText(i18n.t("triage.criteria.feedsEmpty"))).toBeNull();
    expect(getByText(i18n.t("common.loading"))).toBeTruthy();

    // Feeds error state renders alert + retry button.
    feedsDeferred.reject(new Error("feeds failed"));
    const feedAlert = await waitFor(() => getByRole("alert"));
    expect(feedAlert).toBeTruthy();
    listFeedsMock.mockResolvedValueOnce([
      {
        id: 10,
        title: "Ink & Switch",
        folderId: 1,
        url: "https://example.com/10",
      },
    ]);
    fireEvent.click(getByRole("button", { name: "重试" }));
    await waitFor(() => expect(getByLabelText("选择订阅源")).toBeTruthy());
  });

  it("localizes activeLayers in prompt preview and uses design-system control classes", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "triage_criteria_get_config") return savedConfig;
      if (cmd === "triage_criteria_preview_prompt") {
        return {
          systemPrompt: "LOCALIZED_LAYERS_PROMPT",
          charCount: 23,
          activeLayers: [
            "base",
            "readerProfile",
            "folderOverride",
            "feedOverride",
          ],
          precedenceNote: "",
        };
      }
      throw new Error(`unexpected cmd: ${cmd}`);
    });

    const { baseElement, getByRole, getByText } = renderDialog();
    await waitFor(() => getByRole("button", { name: "预览生效提示词" }));

    fireEvent.click(getByRole("button", { name: "预览生效提示词" }));
    await waitFor(() =>
      expect(getByText("LOCALIZED_LAYERS_PROMPT")).toBeTruthy(),
    );

    const modalText = baseElement.textContent ?? "";
    expect(modalText).toContain("底座 → 读者画像 → 文件夹覆盖 → 订阅源覆盖");
    expect(modalText).not.toContain("readerProfile");
    expect(modalText).not.toContain("folderOverride");
    expect(modalText).not.toContain("feedOverride");

    // Verify design-system classes are applied across controls.
    expect(baseElement.querySelector(".icon-btn")).toBeTruthy();
    expect(baseElement.querySelector(".settings-nav-item")).toBeTruthy();
    expect(baseElement.querySelector(".s-btn")).toBeTruthy();
    expect(baseElement.querySelector(".s-btn.primary")).toBeTruthy();

    fireEvent.click(getByRole("button", { name: /订阅源覆盖/ }));
    expect(baseElement.querySelector(".s-select")).toBeTruthy();
    expect(baseElement.querySelector(".s-text-input")).toBeTruthy();
  });
});

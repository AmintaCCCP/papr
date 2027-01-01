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
import { getBriefingActionsCopy } from "../lib/briefingActions";
import { useToasts } from "../toast";
import type {
  BriefingImChannel,
  BriefingSchedule,
  ImChannelTestResult,
} from "../types";
import BriefingChannelsPanel from "./BriefingChannelsPanel";
import BriefingSchedulesPanel from "./BriefingSchedulesPanel";

const h = vi.hoisted(() => ({
  briefingListImChannels: vi.fn<() => Promise<BriefingImChannel[]>>(
    async () => [],
  ),
  briefingSaveImChannels: vi.fn<
    (channels: BriefingImChannel[]) => Promise<BriefingImChannel[]>
  >(async (channels) => channels),
  briefingTestImChannel: vi.fn<
    (channel: BriefingImChannel) => Promise<ImChannelTestResult>
  >(async () => ({
    ok: true,
    latencyMs: 182,
    statusCode: 200,
    message: "Delivered",
    error: null,
  })),
  briefingListSchedules: vi.fn<() => Promise<BriefingSchedule[]>>(
    async () => [],
  ),
  briefingSaveSchedule: vi.fn(async (s: unknown) => s),
  briefingDeleteSchedule: vi.fn(async () => {}),
  briefingRunScheduleNow: vi.fn(async () => ({})),
  briefingNextCronTimes: vi.fn(async () => []),
  listFeeds: vi.fn(async () => []),
  listFolders: vi.fn(async () => []),
  listTags: vi.fn(async () => []),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    briefingListImChannels: h.briefingListImChannels,
    briefingSaveImChannels: h.briefingSaveImChannels,
    briefingTestImChannel: h.briefingTestImChannel,
    briefingListSchedules: h.briefingListSchedules,
    briefingSaveSchedule: h.briefingSaveSchedule,
    briefingDeleteSchedule: h.briefingDeleteSchedule,
    briefingRunScheduleNow: h.briefingRunScheduleNow,
    briefingNextCronTimes: h.briefingNextCronTimes,
    listFeeds: h.listFeeds,
    listFolders: h.listFolders,
    listTags: h.listTags,
  };
});

function sampleChannel(
  over: Partial<BriefingImChannel> = {},
): BriefingImChannel {
  return {
    id: "feishu-1",
    name: "Team Digest",
    kind: "feishu",
    enabled: true,
    webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test-123",
    secret: "",
    botToken: "",
    chatId: "",
    apiBaseUrl: "",
    parseMode: "",
    useCard: true,
    useEmbed: true,
    barkServerUrl: "https://api.day.app",
    barkDeviceKey: "",
    barkGroup: "Papr",
    barkIcon: "",
    ...over,
  };
}

function renderPanel() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <BriefingChannelsPanel />
    </QueryClientProvider>,
  );
}

describe("BriefingChannelsPanel", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useToasts.getState().clear();
    h.briefingListImChannels.mockReset();
    h.briefingListImChannels.mockResolvedValue([]);
    h.briefingSaveImChannels.mockReset();
    h.briefingSaveImChannels.mockImplementation(async (channels) => channels);
    h.briefingTestImChannel.mockReset();
    h.briefingTestImChannel.mockResolvedValue({
      ok: true,
      latencyMs: 182,
      statusCode: 200,
      message: "Delivered",
      error: null,
    });
  });

  afterEach(() => {
    cleanup();
    useToasts.getState().clear();
  });

  it("keeps the channel form collapsed by default and switches platform fields after clicking Add Channel", async () => {
    renderPanel();

    // Collapsed by default: neither platform tabs nor form fields are rendered.
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByLabelText("Webhook URL")).toBeNull();

    // Expanding via Add Channel reveals platform tabs and default Feishu form.
    fireEvent.click(screen.getByRole("button", { name: "Add Channel" }));
    expect(screen.getByLabelText("Webhook URL")).toBeTruthy();
    expect(screen.getByLabelText("Signing Secret (optional)")).toBeTruthy();
    expect(screen.getByLabelText("Use interactive card layout")).toBeTruthy();

    // Telegram
    fireEvent.click(screen.getByRole("tab", { name: "Telegram" }));
    expect(screen.getByLabelText("Bot Token")).toBeTruthy();
    expect(screen.getByLabelText("Chat ID")).toBeTruthy();
    expect(screen.getByLabelText("Parse Mode")).toBeTruthy();

    // DingTalk
    fireEvent.click(screen.getByRole("tab", { name: "DingTalk" }));
    expect(screen.getByLabelText("Webhook URL")).toBeTruthy();
    expect(screen.getByLabelText("Signing Secret (optional)")).toBeTruthy();

    // Discord
    fireEvent.click(screen.getByRole("tab", { name: "Discord" }));
    expect(screen.getByLabelText("Webhook URL")).toBeTruthy();
    expect(screen.getByLabelText("Use Embed card layout")).toBeTruthy();

    // Slack
    fireEvent.click(screen.getByRole("tab", { name: "Slack" }));
    expect(screen.getByLabelText("Incoming Webhook URL")).toBeTruthy();

    // Bark
    fireEvent.click(screen.getByRole("tab", { name: "Bark" }));
    expect(screen.getByLabelText("Device Key")).toBeTruthy();
    expect(screen.getByLabelText("Bark Server URL")).toBeTruthy();
    expect(screen.getByLabelText("Group (optional)")).toBeTruthy();

    // Cancel collapses the form again.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("tablist")).toBeNull();
  });

  it("tests an unsaved draft channel and displays success and failure diagnostic banners", async () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Add Channel" }));

    fireEvent.change(screen.getByLabelText("Channel Name"), {
      target: { value: "Feishu Morning" },
    });
    fireEvent.change(screen.getByLabelText("Webhook URL"), {
      target: { value: "https://open.feishu.cn/open-apis/bot/v2/hook/abc" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Send Test" }));

    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("Feishu Morning");
    expect(status.textContent).toContain("182ms");
    expect(h.briefingTestImChannel).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "feishu",
        name: "Feishu Morning",
        webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/abc",
      }),
    );

    // Failure case
    h.briefingTestImChannel.mockResolvedValueOnce({
      ok: false,
      latencyMs: 95,
      statusCode: 400,
      message: "Delivery failed",
      error: "HTTP 400: invalid sign",
    });

    fireEvent.click(screen.getByRole("button", { name: "Send Test" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("HTTP 400: invalid sign");
    expect(alert.textContent).toContain("95ms");
  });

  it("saves a new channel, toggles enabled state, and deletes saved channels", async () => {
    let store: BriefingImChannel[] = [
      sampleChannel({ id: "tg-1", kind: "telegram", name: "Personal Bot" }),
    ];
    h.briefingListImChannels.mockImplementation(async () => store);
    h.briefingSaveImChannels.mockImplementation(async (next) => {
      store = next;
      return next;
    });

    renderPanel();
    expect(await screen.findByText(/Telegram · Personal Bot/)).toBeTruthy();

    // Save a new Feishu channel
    fireEvent.click(screen.getByRole("button", { name: "Add Channel" }));
    fireEvent.change(screen.getByLabelText("Channel Name"), {
      target: { value: "Team Group" },
    });
    fireEvent.change(screen.getByLabelText("Webhook URL"), {
      target: { value: "https://open.feishu.cn/open-apis/bot/v2/hook/xyz" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Channel" }));

    await waitFor(() => {
      expect(h.briefingSaveImChannels).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ id: "tg-1" }),
          expect.objectContaining({ kind: "feishu", name: "Team Group" }),
        ]),
      );
    });
    expect(await screen.findByText(/Feishu · Team Group/)).toBeTruthy();

    // Toggle first channel off
    const switches = screen.getAllByRole("switch");
    fireEvent.click(switches[0]);
    await waitFor(() => {
      expect(store[0].enabled).toBe(false);
    });

    // Delete first channel (optimistic hide + delayed undo commit)
    const deleteBtns = screen.getAllByRole("button", {
      name: "Delete channel",
    });
    fireEvent.click(deleteBtns[0]);
    expect(screen.queryByText(/Telegram · Personal Bot/)).toBeNull();
    // Not yet persisted until undo toast expires
    expect(store.some((c) => c.id === "tg-1")).toBe(true);

    const undoToast = useToasts
      .getState()
      .toasts.find((t) => t.priority === "undo");
    expect(undoToast).toBeTruthy();
    await act(async () => {
      useToasts.getState().dismiss(undoToast!.id, "timeout");
    });

    await waitFor(() => {
      expect(store.some((c) => c.id === "tg-1")).toBe(false);
    });
  });

  it("preserves unsaved draft credentials and editing state when saving fails", async () => {
    h.briefingSaveImChannels.mockRejectedValueOnce(new Error("Network down"));
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Add Channel" }));

    fireEvent.change(screen.getByLabelText("Channel Name"), {
      target: { value: "Ops Alert" },
    });
    fireEvent.change(screen.getByLabelText("Webhook URL"), {
      target: { value: "https://open.feishu.cn/open-apis/bot/v2/hook/keep-me" },
    });
    fireEvent.change(screen.getByLabelText("Signing Secret (optional)"), {
      target: { value: "my-secret-token" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Save Channel" }));

    await waitFor(() => {
      expect(useToasts.getState().toasts.some((t) => t.tone === "error")).toBe(
        true,
      );
    });

    expect(
      (screen.getByLabelText("Channel Name") as HTMLInputElement).value,
    ).toBe("Ops Alert");
    expect(
      (screen.getByLabelText("Webhook URL") as HTMLInputElement).value,
    ).toBe("https://open.feishu.cn/open-apis/bot/v2/hook/keep-me");
    expect(
      (screen.getByLabelText("Signing Secret (optional)") as HTMLInputElement)
        .value,
    ).toBe("my-secret-token");
  });

  it("validates required fields and URL protocol across platforms while allowing self-hosted LAN URLs", async () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Add Channel" }));

    // Feishu: empty webhook URL blocked before saving
    fireEvent.click(screen.getByRole("button", { name: "Save Channel" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(h.briefingSaveImChannels).not.toHaveBeenCalled();

    // Invalid protocol blocked
    fireEvent.change(screen.getByLabelText(/^Webhook URL/), {
      target: { value: "ftp://example.com/hook" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Channel" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(h.briefingSaveImChannels).not.toHaveBeenCalled();

    // Telegram: missing bot token & chat ID blocked, LAN apiBaseUrl allowed
    fireEvent.click(screen.getByRole("tab", { name: "Telegram" }));
    fireEvent.click(screen.getByRole("button", { name: "Save Channel" }));
    expect(screen.getAllByRole("alert").length).toBeGreaterThanOrEqual(2);
    expect(h.briefingSaveImChannels).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/^Bot Token/), {
      target: { value: "123456:ABCDEF" },
    });
    fireEvent.change(screen.getByLabelText(/^Chat ID/), {
      target: { value: "-100999" },
    });
    fireEvent.change(screen.getByLabelText(/^Custom API Base URL/), {
      target: { value: "http://192.168.1.50:8081" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Channel" }));
    await waitFor(() => {
      expect(h.briefingSaveImChannels).toHaveBeenCalledTimes(1);
    });

    // Bark: missing deviceKey blocked, self-hosted localhost server allowed
    h.briefingSaveImChannels.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Add Channel" }));
    fireEvent.click(screen.getByRole("tab", { name: "Bark" }));
    fireEvent.click(screen.getByRole("button", { name: "Save Channel" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(h.briefingSaveImChannels).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/^Device Key/), {
      target: { value: "dev-key-1" },
    });
    fireEvent.change(screen.getByLabelText(/^Bark Server URL/), {
      target: { value: "http://127.0.0.1:8080" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Channel" }));
    await waitFor(() => {
      expect(h.briefingSaveImChannels).toHaveBeenCalledTimes(1);
    });
  });

  it("restores a deleted channel on Undo without calling save, and rolls back on commit error", async () => {
    const ch = sampleChannel({
      id: "feishu-undo",
      kind: "feishu",
      name: "Undoable Bot",
    });
    h.briefingListImChannels.mockResolvedValue([ch]);

    renderPanel();
    expect(await screen.findByText(/Feishu · Undoable Bot/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Delete channel" }));
    expect(screen.queryByText(/Feishu · Undoable Bot/)).toBeNull();

    const undoToast = useToasts
      .getState()
      .toasts.find((t) => t.priority === "undo");
    expect(undoToast?.action).toBeTruthy();
    await act(async () => {
      undoToast!.action!.run();
      useToasts.getState().dismiss(undoToast!.id, "action");
    });

    expect(await screen.findByText(/Feishu · Undoable Bot/)).toBeTruthy();
    expect(h.briefingSaveImChannels).not.toHaveBeenCalled();

    // Now delete again and fail commit -> row rolls back
    h.briefingSaveImChannels.mockRejectedValueOnce(new Error("Write failed"));
    fireEvent.click(screen.getByRole("button", { name: "Delete channel" }));
    expect(screen.queryByText(/Feishu · Undoable Bot/)).toBeNull();

    const undoToast2 = useToasts
      .getState()
      .toasts.find((t) => t.priority === "undo");
    await act(async () => {
      useToasts.getState().dismiss(undoToast2!.id, "timeout");
    });

    expect(await screen.findByText(/Feishu · Undoable Bot/)).toBeTruthy();
  });

  it("renders trilingual copy (zh / ja / en) with locale-appropriate latency parentheses", async () => {
    expect(getBriefingActionsCopy("ja").exportMarkdown).toBe(
      ".mdをエクスポート",
    );

    // Japanese
    await i18n.changeLanguage("ja");
    const { unmount } = renderPanel();
    expect(screen.getByText("ネイティブ通知チャネル")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "チャネルを追加" }));
    fireEvent.change(screen.getByLabelText("Webhook URL"), {
      target: { value: "https://open.feishu.cn/open-apis/bot/v2/hook/ja" },
    });
    fireEvent.click(screen.getByRole("button", { name: "テスト送信" }));
    const jaStatus = await screen.findByRole("status");
    expect(jaStatus.textContent).toContain("(182ms)");
    expect(jaStatus.textContent).not.toContain("（182ms）");
    unmount();

    // Chinese
    await i18n.changeLanguage("zh-CN");
    renderPanel();
    expect(screen.getByText("原生推送渠道")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "添加渠道" }));
    fireEvent.change(screen.getByLabelText("Webhook URL"), {
      target: { value: "https://open.feishu.cn/open-apis/bot/v2/hook/zh" },
    });
    fireEvent.click(screen.getByRole("button", { name: "测试发送" }));
    const zhStatus = await screen.findByRole("status");
    expect(zhStatus.textContent).toContain("（182ms）");
  });

  it("displays disabled and deleted IM channel warnings in BriefingSchedulesPanel and allows removing them", async () => {
    const enabledCh = sampleChannel({
      id: "im-ok",
      name: "Active Feishu",
      enabled: true,
    });
    const disabledCh = sampleChannel({
      id: "im-off",
      name: "Paused Slack",
      kind: "slack",
      enabled: false,
    });
    const schedule: BriefingSchedule = {
      id: 1,
      name: "Morning Digest",
      cadence: "daily",
      timeOfDay: "08:00",
      dayOfWeek: null,
      scopeKind: "all",
      folderId: null,
      feedId: null,
      scopeLabel: "All Feeds",
      days: 1,
      enabled: true,
      backfillDays: 0,
      autoBackfill: false,
      webhookIds: ["im:im-ok", "im:im-off", "im:im-gone"],
      emailTo: "",
      lastRunAt: null,
      lastRunDate: null,
      lastStatus: null,
      lastError: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };

    h.briefingListImChannels.mockResolvedValue([enabledCh, disabledCh]);
    h.briefingListSchedules.mockResolvedValue([schedule]);

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={qc}>
        <BriefingSchedulesPanel />
      </QueryClientProvider>,
    );

    // Schedule list card separates active vs. disabled/deleted IM references
    expect(await screen.findByText(/1 IM channel/)).toBeTruthy();
    expect(screen.getByText(/2 inactive IM refs/)).toBeTruthy();

    // Open editor to inspect removable warning chips
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(await screen.findByText(/Paused Slack \(Disabled\)/)).toBeTruthy();
    expect(screen.getByText(/im-gone \(Deleted\)/)).toBeTruthy();

    // Remove the deleted channel chip
    const deletedChip = screen
      .getByText(/im-gone \(Deleted\)/)
      .closest("button") as HTMLButtonElement;
    fireEvent.click(deletedChip);
    expect(screen.queryByText(/im-gone \(Deleted\)/)).toBeNull();
  });
});

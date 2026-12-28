// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { useToasts } from "../toast";
import type { BriefingImChannel, ImChannelTestResult } from "../types";
import BriefingChannelsPanel from "./BriefingChannelsPanel";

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
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    briefingListImChannels: h.briefingListImChannels,
    briefingSaveImChannels: h.briefingSaveImChannels,
    briefingTestImChannel: h.briefingTestImChannel,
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

  it("dynamically switches platform-specific form fields across all 6 IM platforms", async () => {
    renderPanel();

    // Default: Feishu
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
  });

  it("tests an unsaved draft channel and displays success and failure diagnostic banners", async () => {
    renderPanel();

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

    // Delete first channel
    const deleteBtns = screen.getAllByRole("button", {
      name: "Delete channel",
    });
    fireEvent.click(deleteBtns[0]);
    await waitFor(() => {
      expect(store.some((c) => c.id === "tg-1")).toBe(false);
    });
  });
});

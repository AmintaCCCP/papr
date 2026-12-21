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
import type {
  AiBriefing,
  BriefingGap,
  BriefingRun,
  BriefingSchedule,
} from "../types";
import AIBriefingView from "./AIBriefingView";
import { computeNextRunLabel } from "./BriefingSchedulesPanel";

const h = vi.hoisted(() => {
  const listeners = new Map<
    string,
    Array<(event: { payload: unknown }) => void>
  >();
  return {
    listeners,
    listen: vi.fn(
      async (
        event: string,
        cb: (e: { payload: unknown }) => void,
      ): Promise<() => void> => {
        const arr = listeners.get(event) ?? [];
        arr.push(cb);
        listeners.set(event, arr);
        return () => {
          const cur = listeners.get(event) ?? [];
          listeners.set(
            event,
            cur.filter((fn) => fn !== cb),
          );
        };
      },
    ),
    listFolders: vi.fn(async () => []),
    listFeeds: vi.fn(async () => []),
    getSettings: vi.fn(async () => ({})),
    aiListBriefings: vi.fn(async (): Promise<AiBriefing[]> => []),
    aiGenerateBriefing: vi.fn(),
    aiDeleteBriefing: vi.fn(async () => {}),
    aiChatAbort: vi.fn(async () => {}),
    briefingListSchedules: vi.fn(async (): Promise<BriefingSchedule[]> => []),
    briefingCreateSchedule: vi.fn(),
    briefingUpdateSchedule: vi.fn(),
    briefingToggleSchedule: vi.fn(async () => {}),
    briefingDeleteSchedule: vi.fn(async () => {}),
    briefingListRuns: vi.fn(async (): Promise<BriefingRun[]> => []),
    briefingListGaps: vi.fn(async (): Promise<BriefingGap[]> => []),
    briefingBackfillGaps: vi.fn(async (): Promise<AiBriefing[]> => []),
    briefingRetryRun: vi.fn(),
    briefingGetSmtpConfig: vi.fn(async () => ({
      enabled: false,
      host: "",
      port: 587,
      username: "",
      password: "",
      fromAddress: "",
      useTls: true,
    })),
    toastShow: vi.fn(),
    toastError: vi.fn(),
    reportError: vi.fn(),
  };
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: h.listen,
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listFolders: h.listFolders,
    listFeeds: h.listFeeds,
    getSettings: h.getSettings,
    aiListBriefings: h.aiListBriefings,
    aiGenerateBriefing: h.aiGenerateBriefing,
    aiDeleteBriefing: h.aiDeleteBriefing,
    aiChatAbort: h.aiChatAbort,
    briefingListSchedules: h.briefingListSchedules,
    briefingCreateSchedule: h.briefingCreateSchedule,
    briefingUpdateSchedule: h.briefingUpdateSchedule,
    briefingToggleSchedule: h.briefingToggleSchedule,
    briefingDeleteSchedule: h.briefingDeleteSchedule,
    briefingListRuns: h.briefingListRuns,
    briefingListGaps: h.briefingListGaps,
    briefingBackfillGaps: h.briefingBackfillGaps,
    briefingRetryRun: h.briefingRetryRun,
    briefingGetSmtpConfig: h.briefingGetSmtpConfig,
  };
});

vi.mock("../toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../toast")>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show: (...args: unknown[]) => h.toastShow(...args),
      error: (...args: unknown[]) => h.toastError(...args),
    },
    reportError: (...args: unknown[]) => h.reportError(...args),
  };
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
}));

const sampleSchedule = (
  overrides: Partial<BriefingSchedule> = {},
): BriefingSchedule => ({
  id: 1,
  name: "Morning Digest",
  enabled: true,
  cadence: "daily",
  timeOfDay: "08:00",
  dayOfWeek: null,
  scopeKind: "all",
  folderId: null,
  feedId: null,
  scopeLabel: "All",
  days: 1,
  backfillDays: 7,
  autoBackfill: true,
  webhookIds: ["wh-1"],
  emailTo: "reader@example.com",
  lastRunAt: "2026-04-01T08:00:00Z",
  lastRunDate: "2026-04-01",
  lastStatus: "succeeded",
  lastError: null,
  createdAt: "2026-03-01T00:00:00Z",
  updatedAt: "2026-04-01T08:00:00Z",
  ...overrides,
});

const renderView = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <AIBriefingView />
    </QueryClientProvider>,
  );
};

describe("AIBriefingView schedules, backfill, delivery, and live refresh", () => {
  beforeEach(() => {
    h.listeners.clear();
    h.listen.mockClear();
    h.listFolders.mockReset().mockResolvedValue([]);
    h.listFeeds.mockReset().mockResolvedValue([]);
    h.getSettings.mockReset().mockResolvedValue({});
    h.aiListBriefings.mockReset().mockResolvedValue([]);
    h.briefingListSchedules.mockReset().mockResolvedValue([]);
    h.briefingCreateSchedule.mockReset();
    h.briefingToggleSchedule.mockReset().mockResolvedValue(undefined);
    h.briefingDeleteSchedule.mockReset().mockResolvedValue(undefined);
    h.briefingListRuns.mockReset().mockResolvedValue([]);
    h.briefingListGaps.mockReset().mockResolvedValue([]);
    h.briefingBackfillGaps.mockReset().mockResolvedValue([]);
    h.briefingRetryRun.mockReset();
    h.toastShow.mockReset();
    h.toastError.mockReset();
    h.reportError.mockReset();
  });

  afterEach(() => cleanup());

  it("opens the schedules drawer, creates a schedule, and toggles pause/resume", async () => {
    const existing = sampleSchedule();
    h.briefingListSchedules.mockResolvedValue([existing]);
    h.briefingCreateSchedule.mockResolvedValue(
      sampleSchedule({
        id: 2,
        name: "Weekly Wrap",
        cadence: "weekly",
        dayOfWeek: 1,
      }),
    );

    const { container, getByText } = renderView();

    await waitFor(() => {
      expect(
        container.querySelector(".briefing-count-badge")?.textContent,
      ).toBe("1");
    });

    // Open schedules drawer
    fireEvent.click(getByText("Schedules"));
    await waitFor(() => {
      expect(
        container.querySelector(".briefing-schedules-drawer"),
      ).not.toBeNull();
      expect(container.textContent).toContain("Morning Digest");
    });

    // Toggle pause on existing schedule
    fireEvent.click(getByText("Pause"));
    await waitFor(() => {
      expect(h.briefingToggleSchedule).toHaveBeenCalledWith(1, false);
    });

    // Create a new schedule
    fireEvent.click(getByText("New schedule"));
    const nameInput = container.querySelector(
      '.briefing-schedule-form input[type="text"]',
    ) as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "Weekly Wrap" } });

    fireEvent.click(getByText("Save"));

    await waitFor(() => {
      expect(h.briefingCreateSchedule).toHaveBeenCalledTimes(1);
      expect(h.briefingCreateSchedule.mock.calls[0][0].name).toBe(
        "Weekly Wrap",
      );
    });
  });

  it("shows missed-day catchup banner and invokes backfill on click", async () => {
    h.briefingListGaps.mockResolvedValue([
      {
        scheduleId: 1,
        scheduleName: "Morning Digest",
        scheduledDate: "2026-04-02",
        scopeLabel: "All",
        days: 1,
      },
      {
        scheduleId: 1,
        scheduleName: "Morning Digest",
        scheduledDate: "2026-04-03",
        scopeLabel: "All",
        days: 1,
      },
    ]);
    h.briefingBackfillGaps.mockResolvedValue([
      {
        id: 42,
        title: "Morning Digest — 2026-04-02",
        scopeLabel: "All",
        days: 1,
        articleCount: 5,
        content: "# Digest",
        createdAt: "2026-04-04T09:00:00Z",
        scheduleId: 1,
        scheduledDate: "2026-04-02",
      },
    ]);

    const { container, getByText } = renderView();

    await waitFor(() => {
      expect(container.querySelector(".briefing-gap-banner")).not.toBeNull();
      expect(container.textContent).toContain("2 missed scheduled briefing");
    });

    fireEvent.click(getByText("Backfill missed"));
    await waitFor(() => {
      expect(h.briefingBackfillGaps).toHaveBeenCalledTimes(1);
      expect(h.toastShow).toHaveBeenCalled();
    });
  });

  it("renders failed scheduled runs with Retry and shows delivery badges on active briefing", async () => {
    const briefing: AiBriefing = {
      id: 10,
      title: "Morning Digest",
      scopeLabel: "All",
      days: 1,
      articleCount: 8,
      content: "## Highlights\n- Item 1",
      createdAt: "2026-04-04T08:00:00Z",
      scheduleId: 1,
      scheduledDate: "2026-04-04",
    };
    const succeededRun: BriefingRun = {
      id: 100,
      scheduleId: 1,
      scheduleName: "Morning Digest",
      scheduledDate: "2026-04-04",
      triggerKind: "scheduled",
      status: "succeeded",
      briefingId: 10,
      errorMessage: null,
      deliveryLogs: [
        {
          channel: "webhook",
          targetId: "wh-1",
          targetLabel: "Slack Hook",
          status: "ok",
          error: null,
          deliveredAt: "2026-04-04T08:01:00Z",
        },
        {
          channel: "email",
          targetId: "reader@example.com",
          targetLabel: "reader@example.com",
          status: "error",
          error: "SMTP auth rejected",
          deliveredAt: "2026-04-04T08:01:02Z",
        },
      ],
      startedAt: "2026-04-04T08:00:00Z",
      finishedAt: "2026-04-04T08:01:02Z",
    };
    const failedRun: BriefingRun = {
      id: 101,
      scheduleId: 1,
      scheduleName: "Morning Digest",
      scheduledDate: "2026-04-03",
      triggerKind: "scheduled",
      status: "failed",
      briefingId: null,
      errorMessage: "AI budget exceeded",
      deliveryLogs: [],
      startedAt: "2026-04-03T08:00:00Z",
      finishedAt: "2026-04-03T08:00:05Z",
    };

    h.aiListBriefings.mockResolvedValue([briefing]);
    h.briefingListRuns.mockResolvedValue([succeededRun, failedRun]);
    h.briefingRetryRun.mockResolvedValue(briefing);

    const { container, getByText } = renderView();

    await waitFor(() => {
      const pills = container.querySelectorAll(".briefing-status-pill");
      expect(pills.length).toBe(2);
      expect(container.textContent).toContain("Slack Hook");
      expect(container.textContent).toContain("Delivered");
      expect(container.textContent).toContain("SMTP auth rejected");
      expect(
        container.querySelector(".briefing-history-failed"),
      ).not.toBeNull();
    });

    fireEvent.click(getByText("Retry"));
    await waitFor(() => {
      expect(h.briefingRetryRun).toHaveBeenCalledWith(1, "2026-04-03");
    });
  });

  it("refreshes briefings queries when the briefings-updated Tauri event fires", async () => {
    renderView();
    await waitFor(() => {
      expect(h.aiListBriefings).toHaveBeenCalledTimes(1);
      expect(h.listeners.get("briefings-updated")?.length).toBe(1);
    });

    await act(async () => {
      for (const cb of h.listeners.get("briefings-updated") ?? []) {
        cb({ payload: { scheduleId: 1 } });
      }
    });

    await waitFor(() => {
      expect(h.aiListBriefings.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
  });

  it("computes next run labels for paused, daily, and weekly schedules", () => {
    const t = (key: string, opts?: Record<string, unknown>) =>
      `${key}:${JSON.stringify(opts ?? {})}`;
    const now = new Date("2026-04-06T07:00:00"); // Monday 07:00

    expect(
      computeNextRunLabel(sampleSchedule({ enabled: false }), t, now),
    ).toContain("briefing.schedule.paused");
    expect(
      computeNextRunLabel(sampleSchedule({ timeOfDay: "08:30" }), t, now),
    ).toContain("briefing.schedule.nextToday");
    expect(
      computeNextRunLabel(sampleSchedule({ timeOfDay: "06:00" }), t, now),
    ).toContain("briefing.schedule.nextTomorrow");
    expect(
      computeNextRunLabel(
        sampleSchedule({ cadence: "weekly", dayOfWeek: 5, timeOfDay: "09:00" }),
        t,
        now,
      ),
    ).toContain("briefing.schedule.nextWeekday");
  });
});

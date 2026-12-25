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
import {
  consumeSettingsScrollTarget,
  SETTINGS_OPEN_EVENT,
} from "../lib/settingsNav";
import { useToasts } from "../toast";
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
    getSetting: vi.fn(async (_key: string): Promise<string | null> => null),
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
    getSetting: h.getSetting,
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
  revealItemInDir: vi.fn(async () => {}),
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
    h.getSetting.mockReset().mockResolvedValue(null);
    h.getSettings.mockReset().mockResolvedValue({});
    h.briefingGetSmtpConfig.mockReset().mockResolvedValue({
      enabled: false,
      host: "",
      port: 587,
      username: "",
      password: "",
      fromAddress: "",
      useTls: true,
    });
    useToasts.getState().clear();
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

  it("opens the schedules modal, creates a schedule, and toggles pause/resume", async () => {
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

    const { container, getByText, getByRole } = renderView();

    await waitFor(() => {
      expect(
        container.querySelector(".briefing-count-badge")?.textContent,
      ).toBe("1");
    });

    // Open schedules modal dialog (not an inline dropdown drawer)
    fireEvent.click(getByText("Schedules"));
    await waitFor(() => {
      const dialog = getByRole("dialog");
      expect(dialog.getAttribute("aria-modal")).toBe("true");
      expect(dialog.className).toContain("briefing-schedule-modal");
      expect(container.querySelector(".briefing-schedules-drawer")).toBeNull();
      expect(dialog.textContent).toContain("Morning Digest");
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

  it("localizes coded delivery log errors in visible text and title", async () => {
    await i18n.changeLanguage("en");
    const briefing: AiBriefing = {
      id: 11,
      title: "Morning Digest",
      scopeLabel: "All",
      days: 1,
      articleCount: 3,
      content: "## Highlights\n- Item 1",
      createdAt: "2026-04-04T08:00:00Z",
      scheduleId: 1,
      scheduledDate: "2026-04-04",
    };
    const run: BriefingRun = {
      id: 110,
      scheduleId: 1,
      scheduleName: "Morning Digest",
      scheduledDate: "2026-04-04",
      triggerKind: "scheduled",
      status: "succeeded",
      briefingId: 11,
      errorMessage: null,
      deliveryLogs: [
        {
          channel: "email",
          targetId: "reader@example.com",
          targetLabel: "reader@example.com",
          status: "error",
          error: "smtpTimeout: 15s",
          deliveredAt: "2026-04-04T08:01:00Z",
        },
        {
          channel: "email",
          targetId: "other@example.com",
          targetLabel: "other@example.com",
          status: "error",
          error: "smtpDisabled",
          deliveredAt: "2026-04-04T08:01:02Z",
        },
      ],
      startedAt: "2026-04-04T08:00:00Z",
      finishedAt: "2026-04-04T08:01:02Z",
    };
    h.aiListBriefings.mockResolvedValue([briefing]);
    h.briefingListRuns.mockResolvedValue([run]);

    const { container } = renderView();

    await waitFor(() => {
      const pills = container.querySelectorAll(".briefing-status-pill");
      expect(pills.length).toBe(2);
      const timeoutText = "SMTP delivery timed out after 15s";
      const disabledText = "SMTP email delivery is disabled in Settings";
      expect(pills[0].textContent).toContain(timeoutText);
      expect(pills[0].getAttribute("title")).toBe(timeoutText);
      expect(pills[1].textContent).toContain(disabledText);
      expect(pills[1].getAttribute("title")).toBe(disabledText);
      expect(container.textContent).not.toContain("smtpTimeout");
      expect(container.textContent).not.toContain("smtpDisabled");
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

  it("shows SMTP warning, Configure SMTP deep-link, empty webhooks hint, and warns on save when SMTP is disabled", async () => {
    await i18n.changeLanguage("en");
    h.briefingCreateSchedule.mockResolvedValue(sampleSchedule({ id: 9 }));

    const openedSections: string[] = [];
    const onOpenSettings = (e: Event) => {
      openedSections.push((e as CustomEvent<string>).detail);
    };
    window.addEventListener(SETTINGS_OPEN_EVENT, onOpenSettings);

    try {
      const { container, getByText, findByText } = renderView();
      fireEvent.click(getByText("Schedules"));
      await waitFor(() => {
        expect(h.briefingGetSmtpConfig).toHaveBeenCalled();
      });

      fireEvent.click(getByText("New schedule"));

      // Empty webhooks state + Set Up Webhook deep-link (auto-closes modal)
      const setupWhBtn = await findByText("Set Up Webhook");
      fireEvent.click(setupWhBtn);
      expect(openedSections).toContain("integrations");
      await waitFor(() => {
        expect(container.querySelector(".briefing-schedule-modal")).toBeNull();
      });

      // Reopen modal for SMTP disabled warning + Configure SMTP deep-link
      fireEvent.click(getByText("Schedules"));
      fireEvent.click(await findByText("New schedule"));
      const configSmtpBtn = await findByText("Configure SMTP");
      fireEvent.click(configSmtpBtn);
      expect(openedSections).toContain("ai");
      expect(consumeSettingsScrollTarget("briefing-smtp-section")).toBe(true);
      await waitFor(() => {
        expect(container.querySelector(".briefing-schedule-modal")).toBeNull();
      });

      // Reopen modal and save with non-empty emailTo while SMTP is disabled
      fireEvent.click(getByText("Schedules"));
      fireEvent.click(await findByText("New schedule"));
      const emailInput = container.querySelector(
        'input[placeholder="you@example.com"]',
      ) as HTMLInputElement;
      fireEvent.change(emailInput, { target: { value: "alerts@example.com" } });
      fireEvent.click(getByText("Save"));

      await waitFor(() => {
        expect(h.briefingCreateSchedule).toHaveBeenCalledTimes(1);
        expect(
          useToasts
            .getState()
            .toasts.some((toastItem) =>
              toastItem.text.includes("SMTP is currently disabled"),
            ),
        ).toBe(true);
      });
    } finally {
      window.removeEventListener(SETTINGS_OPEN_EVENT, onOpenSettings);
      useToasts.getState().clear();
    }
  });

  it("toggles webhook chip active class and aria-pressed, renders localized Edit label, and closes modal on Escape, Close button, and backdrop click", async () => {
    h.briefingListSchedules.mockResolvedValue([sampleSchedule()]);
    h.getSetting.mockImplementation(async (key: string) => {
      if (key === "integrations") {
        return JSON.stringify({
          builtins: {},
          customs: [
            {
              id: "wh-1",
              name: "Slack Hook",
              kind: "webhook",
              url: "https://hooks.example.com/1",
              enabled: true,
            },
          ],
        });
      }
      return null;
    });

    const { container, getByText, findByRole, queryByRole } = renderView();

    // Check localized Edit labels across en, zh, ja
    await i18n.changeLanguage("en");
    fireEvent.click(getByText("Schedules"));
    await waitFor(() => {
      const backdrop = container.querySelector(".settings-backdrop");
      expect(backdrop?.getAttribute("data-papr-overlay")).toBe("modal");
      const dialog = queryByRole("dialog");
      expect(dialog).not.toBeNull();
      expect(dialog?.getAttribute("aria-modal")).toBe("true");
      expect(container.querySelector(".briefing-schedules-drawer")).toBeNull();
      expect(container.textContent).toContain("Edit");
    });

    await act(async () => {
      await i18n.changeLanguage("zh");
    });
    expect(container.textContent).toContain("编辑");

    await act(async () => {
      await i18n.changeLanguage("ja");
    });
    expect(container.textContent).toContain("編集");

    await act(async () => {
      await i18n.changeLanguage("en");
    });

    // Open New schedule and toggle webhook chip
    fireEvent.click(getByText("New schedule"));
    const chip = await findByRole("button", { name: "Slack Hook" });
    expect(chip.getAttribute("aria-pressed")).toBe("false");
    expect(chip.className).not.toContain("active");

    fireEvent.click(chip);
    expect(chip.getAttribute("aria-pressed")).toBe("true");
    expect(chip.className).toContain("active");

    // Clicking inside the dialog does not close it
    const dialog = queryByRole("dialog") as HTMLElement;
    fireEvent.click(dialog);
    expect(queryByRole("dialog")).not.toBeNull();

    // Pressing Escape closes the schedules modal
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(queryByRole("dialog")).toBeNull();

    // Re-open and close via Close button
    fireEvent.click(getByText("Schedules"));
    await waitFor(() => expect(queryByRole("dialog")).not.toBeNull());
    const closeBtn = await findByRole("button", { name: "Close" });
    fireEvent.click(closeBtn);
    expect(queryByRole("dialog")).toBeNull();

    // Re-open and close via backdrop click (mousedown + mouseup + click on backdrop)
    fireEvent.click(getByText("Schedules"));
    await waitFor(() => expect(queryByRole("dialog")).not.toBeNull());
    const backdrop = container.querySelector(
      ".settings-backdrop",
    ) as HTMLElement;
    fireEvent.mouseDown(backdrop);
    fireEvent.mouseUp(backdrop);
    fireEvent.click(backdrop);
    expect(queryByRole("dialog")).toBeNull();
  });

  it("localizes standard and legacy English briefing run and schedule errors", async () => {
    await i18n.changeLanguage("zh");
    h.briefingListRuns.mockResolvedValue([
      {
        id: 101,
        scheduleId: 1,
        scheduleName: "Daily Digest",
        scheduledDate: "2026-12-20",
        status: "failed",
        briefingId: null,
        errorMessage: "AI response was incomplete",
        triggerKind: "scheduled",
        deliveryLogs: [],
        startedAt: "2026-12-20 08:00:00",
        finishedAt: "2026-12-20 08:01:00",
      },
      {
        id: 102,
        scheduleId: 2,
        scheduleName: "Evening Digest",
        scheduledDate: "2026-12-21",
        status: "failed",
        briefingId: null,
        errorMessage: "aiEmptyResponse",
        triggerKind: "scheduled",
        deliveryLogs: [],
        startedAt: "2026-12-21 20:00:00",
        finishedAt: "2026-12-21 20:01:00",
      },
    ]);
    h.briefingListSchedules.mockResolvedValue([
      sampleSchedule({
        id: 1,
        name: "Daily Digest",
        lastStatus: "error",
        lastError: "AI returned an empty briefing",
      }),
      sampleSchedule({
        id: 2,
        name: "Evening Digest",
        lastStatus: "error",
        lastError: "aiIncompleteResponse",
      }),
    ]);

    const { container, getByText } = renderView();

    await waitFor(() => {
      const reasons = Array.from(
        container.querySelectorAll(".briefing-failed-reason"),
      );
      expect(reasons).toHaveLength(2);
      expect(reasons[0].textContent).toBe(i18n.t("error.aiIncompleteResponse"));
      expect(reasons[0].getAttribute("title")).toBe(
        i18n.t("error.aiIncompleteResponse"),
      );
      expect(reasons[1].textContent).toBe(i18n.t("error.aiEmptyResponse"));
      expect(reasons[1].getAttribute("title")).toBe(
        i18n.t("error.aiEmptyResponse"),
      );
    });

    // Open schedules drawer and verify localized error pill tooltips
    fireEvent.click(getByText(i18n.t("briefing.schedule.button")));
    await waitFor(() => {
      const pills = Array.from(
        container.querySelectorAll(".briefing-status-pill.error"),
      );
      expect(pills).toHaveLength(2);
      expect(pills[0].getAttribute("title")).toBe(
        i18n.t("error.aiEmptyResponse"),
      );
      expect(pills[1].getAttribute("title")).toBe(
        i18n.t("error.aiIncompleteResponse"),
      );
    });
    await i18n.changeLanguage("en");
  });
});

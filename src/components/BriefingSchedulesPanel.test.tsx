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
import { useToasts } from "../toast";
import type { BriefingSchedule, BriefingSmtpConfig } from "../types";
import BriefingSchedulesPanel from "./BriefingSchedulesPanel";

const h = vi.hoisted(() => ({
  listFolders: vi.fn(async () => []),
  listFeeds: vi.fn(async () => []),
  briefingListSchedules: vi.fn<() => Promise<BriefingSchedule[]>>(
    async () => [],
  ),
  briefingCreateSchedule: vi.fn(),
  briefingUpdateSchedule: vi.fn(),
  briefingToggleSchedule: vi.fn(async () => {}),
  briefingDeleteSchedule: vi.fn(async () => {}),
  briefingGetSmtpConfig: vi.fn<() => Promise<BriefingSmtpConfig>>(async () => ({
    enabled: false,
    host: "",
    port: 587,
    username: "",
    password: "",
    from: "",
    useTls: false,
    starttls: true,
  })),
  getSetting: vi.fn(async () => null),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listFolders: h.listFolders,
    listFeeds: h.listFeeds,
    briefingListSchedules: h.briefingListSchedules,
    briefingCreateSchedule: h.briefingCreateSchedule,
    briefingUpdateSchedule: h.briefingUpdateSchedule,
    briefingToggleSchedule: h.briefingToggleSchedule,
    briefingDeleteSchedule: h.briefingDeleteSchedule,
    briefingGetSmtpConfig: h.briefingGetSmtpConfig,
    getSetting: h.getSetting,
  };
});

function sampleSchedule(
  over: Partial<BriefingSchedule> = {},
): BriefingSchedule {
  return {
    id: 1,
    name: "Morning Unread",
    cadence: "daily",
    timeOfDay: "07:30",
    dayOfWeek: null,
    scopeKind: "unread",
    folderId: null,
    feedId: null,
    scopeLabel: "Unread",
    days: 1,
    enabled: true,
    backfillDays: 3,
    autoBackfill: true,
    webhookIds: [],
    emailTo: "",
    lastRunAt: null,
    lastRunDate: null,
    lastStatus: null,
    lastError: null,
    createdAt: "2026-04-10T00:00:00Z",
    updatedAt: "2026-04-10T00:00:00Z",
    ...over,
  };
}

function renderPanel() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <BriefingSchedulesPanel />
    </QueryClientProvider>,
  );
}

describe("BriefingSchedulesPanel", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useToasts.getState().clear();
    h.briefingListSchedules.mockReset();
    h.briefingListSchedules.mockResolvedValue([]);
    h.briefingCreateSchedule.mockReset();
    h.briefingDeleteSchedule.mockReset();
    h.briefingDeleteSchedule.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    useToasts.getState().clear();
  });

  it("shows loading state while pending, error state with retry on rejection, and empty state when loaded empty", async () => {
    let rejectFirst!: (err: Error) => void;
    h.briefingListSchedules.mockImplementationOnce(
      () =>
        new Promise<BriefingSchedule[]>((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );
    h.briefingListSchedules.mockResolvedValueOnce([]);

    renderPanel();

    const loading = screen.getByRole("status");
    expect(loading.textContent).toContain("Loading");
    expect(screen.queryByText(/No recurring schedules yet/i)).toBeNull();

    await act(async () => {
      rejectFirst(new Error("db busy"));
    });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load");
    expect(screen.queryByText(/No recurring schedules yet/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByText(/No recurring schedules yet/i)).toBeTruthy();
    expect(h.briefingListSchedules).toHaveBeenCalledTimes(2);
  });

  it("uses withUndo for deletion: undo restores without calling API, dismiss commits API delete", async () => {
    const sched = sampleSchedule({ id: 42, name: "Daily Tech" });
    h.briefingListSchedules.mockResolvedValue([sched]);

    renderPanel();
    expect(await screen.findByText("Daily Tech")).toBeTruthy();

    // Delete and undo
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(screen.queryByText("Daily Tech")).toBeNull();
    expect(h.briefingDeleteSchedule).not.toHaveBeenCalled();

    const undoToast = useToasts
      .getState()
      .toasts.find((item) => item.priority === "undo");
    expect(undoToast).toBeTruthy();
    expect(undoToast?.action?.label).toBe("Undo");

    act(() => {
      undoToast?.action?.run();
      if (undoToast) useToasts.getState().dismiss(undoToast.id, "action");
    });

    expect(await screen.findByText("Daily Tech")).toBeTruthy();
    expect(h.briefingDeleteSchedule).not.toHaveBeenCalled();

    // Delete and dismiss without undo -> commits
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(screen.queryByText("Daily Tech")).toBeNull();

    const commitToast = useToasts
      .getState()
      .toasts.find((item) => item.priority === "undo");
    expect(commitToast).toBeTruthy();

    act(() => {
      if (commitToast) useToasts.getState().dismiss(commitToast.id, "timeout");
    });

    await waitFor(() => {
      expect(h.briefingDeleteSchedule).toHaveBeenCalledWith(42);
    });
  });

  it("renders inline error banner for failed schedules while preserving status pill title", async () => {
    h.briefingListSchedules.mockResolvedValue([
      sampleSchedule({
        id: 7,
        name: "Broken Digest",
        lastStatus: "error",
        lastError: "AI returned an empty briefing",
      }),
    ]);

    const { container } = renderPanel();
    expect(await screen.findByText("Broken Digest")).toBeTruthy();

    const pill = container.querySelector(".briefing-status-pill.error");
    expect(pill).toBeTruthy();
    expect(pill?.getAttribute("title")).toBeTruthy();

    const banner = container.querySelector(".briefing-schedule-error-banner");
    expect(banner).toBeTruthy();
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.textContent).toBe(pill?.getAttribute("title"));
  });

  it("disables and unchecks autoBackfill when backfillDays is set to 0 and submits autoBackfill: false", async () => {
    h.briefingCreateSchedule.mockResolvedValue(
      sampleSchedule({ id: 9, backfillDays: 0, autoBackfill: false }),
    );

    const { container } = renderPanel();
    fireEvent.click(await screen.findByText("New schedule"));

    const autoBackfillCheckbox = container.querySelector(
      '.briefing-field-check input[type="checkbox"]',
    ) as HTMLInputElement;
    expect(autoBackfillCheckbox.checked).toBe(true);
    expect(autoBackfillCheckbox.disabled).toBe(false);

    const selects = container.querySelectorAll("select");
    const backfillSelect = Array.from(selects).find((sel) =>
      Array.from(sel.options).some((opt) => opt.value === "0"),
    ) as HTMLSelectElement;
    expect(backfillSelect).toBeTruthy();

    fireEvent.change(backfillSelect, { target: { value: "0" } });
    expect(autoBackfillCheckbox.checked).toBe(false);
    expect(autoBackfillCheckbox.disabled).toBe(true);

    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => {
      expect(h.briefingCreateSchedule).toHaveBeenCalledWith(
        expect.objectContaining({
          backfillDays: 0,
          autoBackfill: false,
        }),
      );
    });
  });
});

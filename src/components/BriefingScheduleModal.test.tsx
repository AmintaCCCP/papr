// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { dispatchOpenSettings } from "../lib/settingsNav";
import BriefingScheduleModal from "./BriefingScheduleModal";

const h = vi.hoisted(() => ({
  listFolders: vi.fn(async () => []),
  listFeeds: vi.fn(async () => []),
  briefingListSchedules: vi.fn(async () => []),
  briefingGetSmtpConfig: vi.fn(async () => ({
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
    briefingGetSmtpConfig: h.briefingGetSmtpConfig,
    getSetting: h.getSetting,
  };
});

function renderModal(onClose = vi.fn()) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    onClose,
    ...render(
      <QueryClientProvider client={qc}>
        <BriefingScheduleModal onClose={onClose} />
      </QueryClientProvider>,
    ),
  };
}

describe("BriefingScheduleModal", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  afterEach(() => {
    cleanup();
  });

  it("closes automatically when SETTINGS_OPEN_EVENT is dispatched", () => {
    const { onClose } = renderModal();
    dispatchOpenSettings("integrations");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes automatically when clicking Set Up Webhook or Configure SMTP inside the modal", async () => {
    const { onClose, findByText, getByText } = renderModal();
    fireEvent.click(getByText("New schedule"));

    const setupWhBtn = await findByText("Set Up Webhook");
    fireEvent.click(setupWhBtn);
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    const configSmtpBtn = await findByText("Configure SMTP");
    fireEvent.click(configSmtpBtn);
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(2);
    });
  });
});

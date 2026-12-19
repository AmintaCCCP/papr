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
import { MobileWebGroup } from "./SettingsDialog";

const mocks = vi.hoisted(() => {
  if (
    typeof globalThis.localStorage === "undefined" ||
    typeof globalThis.localStorage?.getItem !== "function"
  ) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
        clear: () => store.clear(),
      },
    });
  }
  return {
    webServerStatus: vi.fn(),
    webServerRefreshPairCode: vi.fn(),
    webServerStart: vi.fn(),
    webServerStop: vi.fn(),
    getSetting: vi.fn().mockResolvedValue("0"),
    setSetting: vi.fn().mockResolvedValue(undefined),
    refreshTray: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    webServerStatus: mocks.webServerStatus,
    webServerRefreshPairCode: mocks.webServerRefreshPairCode,
    webServerStart: mocks.webServerStart,
    webServerStop: mocks.webServerStop,
    getSetting: mocks.getSetting,
    setSetting: mocks.setSetting,
    refreshTray: mocks.refreshTray,
  };
});

function renderGroup(onToast = vi.fn()) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    onToast,
    ...render(
      <QueryClientProvider client={qc}>
        <MobileWebGroup onToast={onToast} />
      </QueryClientProvider>,
    ),
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  await i18n.changeLanguage("en");
  mocks.getSetting.mockResolvedValue("0");
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("MobileWebGroup", () => {
  it("shows live QR countdown and keeps manual token + stable link collapsed in a disclosure", async () => {
    mocks.webServerStatus.mockResolvedValue({
      running: true,
      port: 14320,
      token: "ABCDEFGHIJ1234567890",
      url: "http://192.168.1.10:14320/?pair=PAIRCODE1234",
      urls: ["http://192.168.1.10:14320/?pair=PAIRCODE1234"],
      pairCodeExpiresInSecs: 582,
    });

    const { container, getByTestId } = renderGroup();

    await waitFor(() => {
      expect(getByTestId("qr-expiry-status").textContent).toContain("9:42");
    });

    const details = container.querySelector("details");
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain(
      "http://192.168.1.10:14320/#token=ABCDEFGHIJ1234567890",
    );
  });

  it("shows expired/used badge when pair code is consumed and mints a fresh code on Refresh QR code", async () => {
    mocks.webServerStatus.mockResolvedValue({
      running: true,
      port: 14320,
      token: "ABCDEFGHIJ1234567890",
      url: "http://192.168.1.10:14320/",
      urls: ["http://192.168.1.10:14320/"],
      pairCodeExpiresInSecs: null,
    });
    mocks.webServerRefreshPairCode.mockResolvedValue({
      running: true,
      port: 14320,
      token: "ABCDEFGHIJ1234567890",
      url: "http://192.168.1.10:14320/?pair=FRESHCode999",
      urls: ["http://192.168.1.10:14320/?pair=FRESHCode999"],
      pairCodeExpiresInSecs: 600,
    });

    const { getByTestId, getByRole, onToast, container } = renderGroup();

    await waitFor(() => {
      expect(getByTestId("qr-expiry-status").textContent).toBe(
        i18n.t("settings.sync.mobileWebQrExpiredOrUsed"),
      );
    });

    await act(async () => {
      fireEvent.click(
        getByRole("button", {
          name: i18n.t("settings.sync.mobileWebQrRefresh"),
        }),
      );
    });

    await waitFor(() => {
      expect(mocks.webServerRefreshPairCode).toHaveBeenCalledTimes(1);
      expect(getByTestId("qr-expiry-status").textContent).toContain("10:00");
      expect(container.textContent).toContain("?pair=FRESHCode999");
      expect(onToast).toHaveBeenCalledWith(
        i18n.t("settings.sync.mobileWebQrRefreshed"),
      );
    });
  });
});

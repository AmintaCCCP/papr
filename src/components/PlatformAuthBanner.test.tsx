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
import { useToasts } from "../toast";
import type { PlatformAuthStatus } from "../types";
import PlatformAuthBanner from "./PlatformAuthBanner";

const h = vi.hoisted(() => ({
  getPlatformAuthStatus: vi.fn(),
  openXiaohongshuSignin: vi.fn(async () => {}),
  resetPlatformCircuitBreaker: vi.fn(),
  listenHandlers: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getPlatformAuthStatus: h.getPlatformAuthStatus,
    openXiaohongshuSignin: h.openXiaohongshuSignin,
    resetPlatformCircuitBreaker: h.resetPlatformCircuitBreaker,
  };
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(
    async (name: string, cb: (event: { payload: unknown }) => void) => {
      h.listenHandlers.set(name, cb);
      return () => {
        if (h.listenHandlers.get(name) === cb) {
          h.listenHandlers.delete(name);
        }
      };
    },
  ),
}));

const openStatus: PlatformAuthStatus = {
  platform: "xiaohongshu",
  signedIn: true,
  circuitOpen: true,
  needsReauth: true,
  errorCode: "xiaohongshuBlocked",
  reason: "captcha required",
  trippedAt: "2026-12-25T10:00:00Z",
  cookieUpdatedAt: "2026-12-24T10:00:00Z",
  recommendAltAccount: true,
};

const closedStatus: PlatformAuthStatus = {
  ...openStatus,
  circuitOpen: false,
  needsReauth: false,
  errorCode: null,
  reason: null,
  trippedAt: null,
};

function renderBanner() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <PlatformAuthBanner />
    </QueryClientProvider>,
  );
}

describe("PlatformAuthBanner", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useToasts.getState().clear();
    h.listenHandlers.clear();
    h.getPlatformAuthStatus.mockReset().mockResolvedValue(closedStatus);
    h.openXiaohongshuSignin.mockReset().mockResolvedValue(undefined);
    h.resetPlatformCircuitBreaker.mockReset().mockResolvedValue(closedStatus);
  });

  afterEach(() => {
    cleanup();
  });

  it("renders nothing when Xiaohongshu circuit breaker is closed", async () => {
    const { container } = renderBanner();
    await waitFor(() => {
      expect(h.getPlatformAuthStatus).toHaveBeenCalledWith("xiaohongshu");
    });
    expect(container.querySelector(".platform-auth-banner")).toBeNull();
  });

  it("renders alert banner with alt-account hint, verify and reset actions when circuit is open", async () => {
    h.getPlatformAuthStatus.mockResolvedValueOnce(openStatus);
    const { findByRole, getByRole, queryByRole } = renderBanner();

    const alert = await findByRole("alert");
    expect(alert.textContent).toContain(
      i18n.t("platformAuth.banner.xhsCircuitOpen"),
    );
    expect(alert.textContent).toContain(
      i18n.t("platformAuth.banner.xhsAltAccountHint"),
    );

    fireEvent.click(
      getByRole("button", { name: i18n.t("platformAuth.actions.verifyNow") }),
    );
    await waitFor(() => {
      expect(h.openXiaohongshuSignin).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(
      getByRole("button", {
        name: i18n.t("platformAuth.actions.resetBreaker"),
      }),
    );
    await waitFor(() => {
      expect(h.resetPlatformCircuitBreaker).toHaveBeenCalledWith("xiaohongshu");
      expect(queryByRole("alert")).toBeNull();
    });
  });

  it("appears on platform-auth-changed trip and disappears on xiaohongshu-auth-changed recovery", async () => {
    const { queryByRole, findByRole } = renderBanner();

    await waitFor(() => {
      expect(h.listenHandlers.has("platform-auth-changed")).toBe(true);
      expect(h.listenHandlers.has("xiaohongshu-auth-changed")).toBe(true);
    });
    expect(queryByRole("alert")).toBeNull();

    act(() => {
      h.listenHandlers.get("platform-auth-changed")?.({ payload: openStatus });
    });

    await findByRole("alert");

    act(() => {
      h.listenHandlers.get("xiaohongshu-auth-changed")?.({
        payload: { signedIn: true, circuitOpen: false },
      });
    });

    await waitFor(() => {
      expect(queryByRole("alert")).toBeNull();
    });
  });

  it("ignores stale initial getPlatformAuthStatus response when a live event arrives first", async () => {
    let resolveInitial!: (value: PlatformAuthStatus) => void;
    h.getPlatformAuthStatus.mockReturnValueOnce(
      new Promise<PlatformAuthStatus>((resolve) => {
        resolveInitial = resolve;
      }),
    );

    const { findByRole, queryByRole } = renderBanner();

    await waitFor(() => {
      expect(h.listenHandlers.has("platform-auth-changed")).toBe(true);
    });

    // Live event trips breaker before initial fetch resolves.
    act(() => {
      h.listenHandlers.get("platform-auth-changed")?.({ payload: openStatus });
    });
    await findByRole("alert");

    // Stale closed response resolves later and must NOT hide the banner.
    await act(async () => {
      resolveInitial(closedStatus);
      await Promise.resolve();
    });

    expect(queryByRole("alert")).not.toBeNull();
  });

  it("re-enables action buttons and reports errors when verify or reset rejects", async () => {
    h.getPlatformAuthStatus.mockResolvedValueOnce(openStatus);
    h.openXiaohongshuSignin.mockRejectedValueOnce(new Error("signin failed"));
    h.resetPlatformCircuitBreaker.mockRejectedValueOnce(
      new Error("reset failed"),
    );

    const { findByRole, getByRole } = renderBanner();
    await findByRole("alert");

    const verifyBtn = getByRole("button", {
      name: i18n.t("platformAuth.actions.verifyNow"),
    }) as HTMLButtonElement;
    fireEvent.click(verifyBtn);
    await waitFor(() => {
      expect(verifyBtn.disabled).toBe(false);
      expect(
        useToasts
          .getState()
          .toasts.some((t) => t.text.includes("signin failed")),
      ).toBe(true);
    });

    const resetBtn = getByRole("button", {
      name: i18n.t("platformAuth.actions.resetBreaker"),
    }) as HTMLButtonElement;
    fireEvent.click(resetBtn);
    await waitFor(() => {
      expect(resetBtn.disabled).toBe(false);
      expect(
        useToasts
          .getState()
          .toasts.some((t) => t.text.includes("reset failed")),
      ).toBe(true);
    });
  });

  it("clears stale reason/error metadata when xiaohongshu-auth-changed closes the breaker", async () => {
    h.getPlatformAuthStatus.mockResolvedValueOnce(openStatus);
    const { findByRole, queryByRole } = renderBanner();

    await waitFor(() => {
      expect(h.listenHandlers.has("xiaohongshu-auth-changed")).toBe(true);
    });
    await findByRole("alert");

    act(() => {
      h.listenHandlers.get("xiaohongshu-auth-changed")?.({
        payload: { signedIn: true, circuitOpen: false },
      });
    });

    await waitFor(() => {
      expect(queryByRole("alert")).toBeNull();
    });
  });
});

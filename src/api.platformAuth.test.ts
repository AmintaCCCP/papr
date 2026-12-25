// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlatformAuthStatus } from "./types";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: h.invoke,
  Channel: vi.fn(),
}));

import {
  clearPlatformAuth,
  getPlatformAuthStatus,
  listPlatformAuthStatuses,
  openXiaohongshuSignin,
  resetPlatformCircuitBreaker,
  syncPlatformCookies,
} from "./api";

describe("platform auth API wrappers", () => {
  beforeEach(() => {
    h.invoke.mockReset();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it("degrades safely outside Tauri runtime without invoking IPC", async () => {
    await expect(openXiaohongshuSignin()).resolves.toBeUndefined();
    const xhs = await getPlatformAuthStatus("xiaohongshu");
    expect(xhs).toMatchObject({
      platform: "xiaohongshu",
      signedIn: false,
      circuitOpen: false,
      needsReauth: false,
      recommendAltAccount: true,
    });
    const yt = await getPlatformAuthStatus("youtube");
    expect(yt).toMatchObject({
      platform: "youtube",
      signedIn: false,
      circuitOpen: false,
      needsReauth: false,
      recommendAltAccount: false,
    });

    const all = await listPlatformAuthStatuses();
    expect(all.map((s) => s.platform)).toEqual(["xiaohongshu", "youtube"]);

    await expect(clearPlatformAuth("xiaohongshu")).resolves.toEqual(xhs);
    await expect(resetPlatformCircuitBreaker("xiaohongshu")).resolves.toEqual(
      xhs,
    );
    await expect(syncPlatformCookies("youtube")).resolves.toEqual(yt);
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("invokes exact Rust Tauri commands when __TAURI_INTERNALS__ is present", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const status: PlatformAuthStatus = {
      platform: "xiaohongshu",
      signedIn: true,
      circuitOpen: false,
      needsReauth: false,
      errorCode: null,
      reason: null,
      trippedAt: null,
      cookieUpdatedAt: "2026-12-25T10:00:00Z",
      recommendAltAccount: true,
    };
    h.invoke.mockResolvedValue(status);

    await openXiaohongshuSignin("https://www.xiaohongshu.com/explore");
    expect(h.invoke).toHaveBeenCalledWith("open_xiaohongshu_signin", {
      targetUrl: "https://www.xiaohongshu.com/explore",
    });

    await openXiaohongshuSignin();
    expect(h.invoke).toHaveBeenCalledWith("open_xiaohongshu_signin", {
      targetUrl: null,
    });

    await expect(getPlatformAuthStatus("xiaohongshu")).resolves.toEqual(status);
    expect(h.invoke).toHaveBeenCalledWith("get_platform_auth_status", {
      platform: "xiaohongshu",
    });

    h.invoke.mockResolvedValueOnce([status]);
    await expect(listPlatformAuthStatuses()).resolves.toEqual([status]);
    expect(h.invoke).toHaveBeenCalledWith("list_platform_auth_statuses");

    await expect(clearPlatformAuth("youtube")).resolves.toEqual(status);
    expect(h.invoke).toHaveBeenCalledWith("clear_platform_auth", {
      platform: "youtube",
    });

    await expect(resetPlatformCircuitBreaker("xiaohongshu")).resolves.toEqual(
      status,
    );
    expect(h.invoke).toHaveBeenCalledWith("reset_platform_circuit_breaker", {
      platform: "xiaohongshu",
    });

    await expect(syncPlatformCookies("xiaohongshu")).resolves.toEqual(status);
    expect(h.invoke).toHaveBeenCalledWith("sync_platform_cookies", {
      platform: "xiaohongshu",
    });
  });
});

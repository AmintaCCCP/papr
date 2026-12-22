// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    setSetting: vi.fn(async () => {}),
    refreshTray: vi.fn(async () => {}),
  };
});

import i18n from "../i18n";
import { persistedErrorText } from "./errors";

describe("persistedErrorText", () => {
  afterEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("localizes bare coded errors across en, ja, and zh", async () => {
    await i18n.changeLanguage("en");
    expect(persistedErrorText("cloudSyncAuthFailed")).toBe(
      i18n.t("error.cloudSyncAuthFailed"),
    );
    expect(persistedErrorText("cloudSyncAuthFailed")).toContain("WebDAV");

    await i18n.changeLanguage("ja");
    expect(persistedErrorText("cloudSyncAuthFailed")).toBe(
      i18n.t("error.cloudSyncAuthFailed"),
    );
    expect(persistedErrorText("cloudSyncAuthFailed")).not.toBe(
      "cloudSyncAuthFailed",
    );

    await i18n.changeLanguage("zh");
    expect(persistedErrorText("cloudSyncAuthFailed")).toBe(
      i18n.t("error.cloudSyncAuthFailed"),
    );
    expect(persistedErrorText("cloudSyncAuthFailed")).not.toBe(
      "cloudSyncAuthFailed",
    );
  });

  it("parses code: detail strings and interpolates detail", async () => {
    await i18n.changeLanguage("en");
    expect(persistedErrorText("cloudSyncNetworkError: timeout")).toBe(
      i18n.t("error.cloudSyncNetworkError", { detail: "timeout" }),
    );
    expect(persistedErrorText("cloudSyncNetworkError: timeout")).toContain(
      "timeout",
    );

    // Preserves additional colons inside the detail payload.
    expect(
      persistedErrorText(
        "cloudSyncWebDavError: HTTP 502: bad gateway upstream",
      ),
    ).toBe(
      i18n.t("error.cloudSyncWebDavError", {
        detail: "HTTP 502: bad gateway upstream",
      }),
    );
  });

  it("falls back safely to raw text for unknown codes and free-form messages", async () => {
    await i18n.changeLanguage("en");
    expect(persistedErrorText("notARealCode")).toBe("notARealCode");
    expect(persistedErrorText("notARealCode: extra info")).toBe(
      "notARealCode: extra info",
    );
    expect(persistedErrorText("HTTP 500: Internal Server Error")).toBe(
      "HTTP 500: Internal Server Error",
    );
    expect(persistedErrorText("   ")).toBe("");
  });
});

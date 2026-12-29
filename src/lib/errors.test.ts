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
import { errorText, persistedErrorText } from "./errors";

describe("errorText", () => {
  afterEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("localizes embeddingModelNotReady and asrBinaryInstallFailed across en, zh, and ja", async () => {
    for (const lang of ["en", "zh", "ja"] as const) {
      await i18n.changeLanguage(lang);
      const modelNotReady = errorText({ code: "embeddingModelNotReady" });
      expect(modelNotReady).toBe(i18n.t("error.embeddingModelNotReady"));
      expect(modelNotReady).not.toBe(i18n.t("error.unknown"));

      const asrFailed = errorText({
        code: "asrBinaryInstallFailed",
        detail: "checksum mismatch",
      });
      expect(asrFailed).toBe(
        i18n.t("error.asrBinaryInstallFailed", { detail: "checksum mismatch" }),
      );
      expect(asrFailed).toContain("checksum mismatch");
    }
  });

  it("formats aiBudgetExceeded and notionFailed with detail and degrades cleanly without detail", async () => {
    for (const lang of ["en", "zh", "ja"] as const) {
      await i18n.changeLanguage(lang);

      const withBudget = errorText({
        code: "aiBudgetExceeded",
        detail: "$5.00 / $5.00",
      });
      expect(withBudget).toContain("$5.00 / $5.00");

      const withoutBudget = errorText({ code: "aiBudgetExceeded" });
      expect(withoutBudget).not.toContain("()");
      expect(withoutBudget).not.toContain("（）");
      expect(withoutBudget).toBe(i18n.t("error.aiBudgetExceededNoDetail"));

      const withNotion = errorText({
        code: "notionFailed",
        detail: "HTTP 418",
      });
      expect(withNotion).toContain("HTTP 418");

      const withoutNotion = errorText({ code: "notionFailed" });
      expect(withoutNotion).not.toMatch(/[:：]\s*$/);
      expect(withoutNotion).toBe(i18n.t("error.notionFailedNoDetail"));
    }
  });

  it("cleans dangling punctuation when any {{detail}} template has empty detail", async () => {
    for (const lang of ["en", "zh", "ja"] as const) {
      await i18n.changeLanguage(lang);

      const asrNoDetail = errorText({ code: "asrCloudFailed", detail: "   " });
      expect(asrNoDetail).not.toMatch(/[:：]\s*$/);
      expect(asrNoDetail.length).toBeGreaterThan(0);

      const smtpTimeoutNoDetail = errorText({
        code: "smtpTimeout",
        detail: "",
      });
      expect(smtpTimeoutNoDetail).not.toContain("()");
      expect(smtpTimeoutNoDetail).not.toContain("（）");
      expect(smtpTimeoutNoDetail.length).toBeGreaterThan(0);
    }
  });

  it("localizes freeTranslationAllFailed with endpoint detail across en, zh, and ja", async () => {
    for (const lang of ["en", "zh", "ja"] as const) {
      await i18n.changeLanguage(lang);
      const message = errorText({
        code: "freeTranslationAllFailed",
        detail: "Google: 429; Bing: 503",
      });
      expect(message).toBe(
        i18n.t("error.freeTranslationAllFailed", {
          detail: "Google: 429; Bing: 503",
        }),
      );
      expect(message).toContain("Google: 429; Bing: 503");
    }
  });

  it("never returns [object Object] for structured, unknown, or circular error objects", () => {
    expect(
      errorText({ code: "asrLocalFailed", detail: "HTTP 404 Not Found" }),
    ).not.toContain("[object Object]");
    expect(errorText({ code: "asrLocalFailed", detail: "HTTP 404" })).toContain(
      "HTTP 404",
    );
    expect(errorText({ error: "Upstream timeout" })).toBe("Upstream timeout");
    expect(errorText({ details: "Invalid checksum" })).toBe("Invalid checksum");
    expect(errorText({ status: 404, reason: "missing" })).toContain("missing");
    expect(errorText({})).not.toContain("[object Object]");

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(errorText(circular)).not.toContain("[object Object]");
  });
});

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

    await i18n.changeLanguage("zh");
    expect(
      persistedErrorText("mcpHttpBindFailed: Address already in use"),
    ).toBe(
      i18n.t("error.mcpHttpBindFailed", { detail: "Address already in use" }),
    );
    expect(persistedErrorText("mcpConfigInvalidJson: expected value")).toBe(
      i18n.t("error.mcpConfigInvalidJson", { detail: "expected value" }),
    );
    expect(persistedErrorText("embeddingModelLoadFailed: corrupt file")).toBe(
      i18n.t("error.embeddingModelLoadFailed", { detail: "corrupt file" }),
    );
    expect(persistedErrorText("smtpCommandRejected: auth (535)")).toBe(
      i18n.t("error.smtpCommandRejected", { detail: "auth (535)" }),
    );
  });

  it("avoids dangling punctuation for persisted coded errors with empty detail", async () => {
    for (const lang of ["en", "zh", "ja"] as const) {
      await i18n.changeLanguage(lang);
      const notion = persistedErrorText("notionFailed");
      expect(notion).not.toMatch(/[:：]\s*$/);
      const mcpBind = persistedErrorText("mcpHttpBindFailed:");
      expect(mcpBind).not.toMatch(/[:：]\s*$/);
    }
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

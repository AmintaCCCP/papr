// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "../locales/en.json";
import ja from "../locales/ja.json";
import zh from "../locales/zh.json";

vi.hoisted(() => {
  if (
    typeof globalThis.localStorage === "undefined" ||
    typeof globalThis.localStorage?.getItem !== "function"
  ) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, String(v)),
        removeItem: (k: string) => void store.delete(k),
        clear: () => store.clear(),
      },
    });
  }
});

import i18n from "../i18n";

afterEach(async () => {
  await i18n.changeLanguage("en");
});

describe("lazy locale loading", () => {
  it("provides synchronous English translations before any async load", () => {
    expect(i18n.t("smart.all")).toBe(en.smart.all);
    expect(i18n.t("crash.title")).toBe(en.crash.title);
  });

  it("loads zh and ja locales dynamically via changeLanguage", async () => {
    await i18n.changeLanguage("zh");
    expect(i18n.t("smart.all")).toBe(zh.smart.all);
    expect(i18n.t("triage.drawerEmpty")).toBe(zh.triage.drawerEmpty);

    await i18n.changeLanguage("ja");
    expect(i18n.t("smart.all")).toBe(ja.smart.all);
    expect(i18n.t("triage.drawerEmpty")).toBe(ja.triage.drawerEmpty);

    await i18n.changeLanguage("en");
    expect(i18n.t("smart.all")).toBe(en.smart.all);
  });
});

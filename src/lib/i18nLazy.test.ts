// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import i18n, { i18nReady } from "../i18n";
import en from "../locales/en.json";
import ja from "../locales/ja.json";
import zh from "../locales/zh.json";

afterEach(async () => {
  await i18nReady;
  await i18n.changeLanguage("en");
});

describe("lazy locale loading", () => {
  it("loads startup English translations asynchronously via i18nReady", async () => {
    await i18nReady;
    await i18n.changeLanguage("en");
    expect(i18n.t("smart.all")).toBe(en.smart.all);
    expect(i18n.t("crash.title")).toBe(en.crash.title);
  });

  it("loads en, zh, and ja locales dynamically via changeLanguage", async () => {
    await i18nReady;

    await i18n.changeLanguage("zh");
    expect(i18n.t("smart.all")).toBe(zh.smart.all);
    expect(i18n.t("triage.drawerEmpty")).toBe(zh.triage.drawerEmpty);

    await i18n.changeLanguage("ja");
    expect(i18n.t("smart.all")).toBe(ja.smart.all);
    expect(i18n.t("triage.drawerEmpty")).toBe(ja.triage.drawerEmpty);

    await i18n.changeLanguage("en");
    expect(i18n.t("smart.all")).toBe(en.smart.all);
    expect(i18n.t("crash.title")).toBe(en.crash.title);
  });
});

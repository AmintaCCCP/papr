// App internationalisation. Three bundled languages (zh / en / ja); the
// active one is detected from the macOS system locale on first launch and
// can be overridden from Settings — the choice persists in localStorage.
//
// The active language is also mirrored into the backend settings table so the
// Rust side (e.g. the "new articles" notification) can localise its own text.

import i18n, { type BackendModule } from "i18next";
import { initReactI18next } from "react-i18next";
import * as api from "./api";
import en from "./locales/en.json";

export type Language = "zh" | "en" | "ja";

/** Languages offered in the Settings picker, in display order. */
export const LANGUAGES: { code: Language; label: string }[] = [
  { code: "zh", label: "简体中文" },
  { code: "en", label: "English" },
  { code: "ja", label: "日本語" },
];

const STORAGE_KEY = "language";
const SUPPORTED: Language[] = LANGUAGES.map((l) => l.code);

const LOCALE_LOADERS: Record<
  Exclude<Language, "en">,
  () => Promise<{ default: Record<string, unknown> }>
> = {
  zh: () => import("./locales/zh.json"),
  ja: () => import("./locales/ja.json"),
};

const localeBackend: BackendModule = {
  type: "backend",
  init() {},
  read(language, _namespace, callback) {
    if (language === "en") {
      callback(null, en);
      return;
    }
    const loader = LOCALE_LOADERS[language as Exclude<Language, "en">];
    if (!loader) {
      callback(null, en);
      return;
    }
    loader()
      .then((mod) => callback(null, mod.default))
      .catch((err) =>
        callback(err instanceof Error ? err : new Error(String(err)), null),
      );
  },
};

/** Resolve the startup language: saved choice → system locale → English. */
export function detectLanguage(): Language {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved && SUPPORTED.includes(saved as Language)) return saved as Language;
  const sys = (navigator.language || "en").toLowerCase();
  if (sys.startsWith("zh")) return "zh";
  if (sys.startsWith("ja")) return "ja";
  return "en";
}

/** Mirror the language into the backend so Rust-side text can be localised,
 *  then rebuild the tray menu in the new language. */
function persistToBackend(lang: Language): void {
  api
    .setSetting("language", lang)
    .then(() => api.refreshTray())
    .catch(() => {});
}

/** Switch the active language and remember it across launches. */
export function setLanguage(lang: Language): void {
  localStorage.setItem(STORAGE_KEY, lang);
  void i18n.changeLanguage(lang);
  document.documentElement.lang = lang;
  persistToBackend(lang);
}

export const startupLang = detectLanguage();

export const i18nReady = i18n
  .use(localeBackend)
  .use(initReactI18next)
  .init({
    resources: {
      en: { translation: en },
    },
    partialBundledLanguages: true,
    lng: startupLang,
    fallbackLng: "en",
    interpolation: { escapeValue: false },
  });

// Reflect the detected language onto <html lang> — index.html hardcodes a
// default, so without this a non-zh user starts with the wrong lang attr
// (it drives screen readers, :lang() rules and hyphenation).
document.documentElement.lang = startupLang;

// Sync the detected language to the backend on startup.
persistToBackend(startupLang);

export default i18n;

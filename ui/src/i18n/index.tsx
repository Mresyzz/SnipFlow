import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import { en, TranslationKey } from "./locales/en";
import { zhCN } from "./locales/zh-CN";
import { zhTW } from "./locales/zh-TW";
import { ja } from "./locales/ja";
import { ko } from "./locales/ko";
import { es } from "./locales/es";
import { fr } from "./locales/fr";
import { de } from "./locales/de";

export type Locale = "zh-CN" | "zh-TW" | "en" | "ja" | "ko" | "es" | "fr" | "de";
export type { TranslationKey };

export interface LocaleOption {
  code: Locale;
  nativeLabel: string;
  shortTag: string;
  htmlLang: string;
}

export const SUPPORTED_LOCALES: readonly LocaleOption[] = [
  { code: "zh-CN", nativeLabel: "简体中文", shortTag: "简中", htmlLang: "zh-CN" },
  { code: "zh-TW", nativeLabel: "繁體中文", shortTag: "繁中", htmlLang: "zh-TW" },
  { code: "en", nativeLabel: "English", shortTag: "EN", htmlLang: "en" },
  { code: "ja", nativeLabel: "日本語", shortTag: "JA", htmlLang: "ja" },
  { code: "ko", nativeLabel: "한국어", shortTag: "KO", htmlLang: "ko" },
  { code: "es", nativeLabel: "Español", shortTag: "ES", htmlLang: "es" },
  { code: "fr", nativeLabel: "Français", shortTag: "FR", htmlLang: "fr" },
  { code: "de", nativeLabel: "Deutsch", shortTag: "DE", htmlLang: "de" },
] as const;

const LOCALE_STORAGE_KEY = "snipflow.locale";

const DICTIONARIES: Record<Locale, Record<TranslationKey, string>> = {
  "zh-CN": zhCN,
  "zh-TW": zhTW,
  en,
  ja,
  ko,
  es,
  fr,
  de,
};

export function normalizeLocale(raw: string | null | undefined): Locale | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (!lower) return null;

  if (
    lower === "zh-tw" ||
    lower === "zh-hk" ||
    lower === "zh-mo" ||
    lower.startsWith("zh-hant")
  ) {
    return "zh-TW";
  }
  if (lower === "zh" || lower.startsWith("zh")) {
    return "zh-CN";
  }
  if (lower.startsWith("ja")) return "ja";
  if (lower.startsWith("ko")) return "ko";
  if (lower.startsWith("es")) return "es";
  if (lower.startsWith("fr")) return "fr";
  if (lower.startsWith("de")) return "de";
  if (lower.startsWith("en")) return "en";

  return null;
}

function detectInitialLocale(): Locale {
  if (typeof window !== "undefined") {
    try {
      const saved = normalizeLocale(window.localStorage.getItem(LOCALE_STORAGE_KEY));
      if (saved) return saved;
    } catch {
      // Ignore storage access restrictions
    }

    if (typeof navigator !== "undefined") {
      const candidates =
        Array.isArray(navigator.languages) && navigator.languages.length > 0
          ? navigator.languages
          : [navigator.language];
      for (const candidate of candidates) {
        const matched = normalizeLocale(candidate);
        if (matched) return matched;
      }
    }
  }
  return "en";
}

interface I18nContextValue {
  locale: Locale;
  currentLocaleOption: LocaleOption;
  setLocale: (next: Locale) => void;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export const I18nProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const [locale, setLocaleState] = useState<Locale>(detectInitialLocale);

  const currentLocaleOption =
    SUPPORTED_LOCALES.find((item) => item.code === locale) ?? SUPPORTED_LOCALES[2];

  useEffect(() => {
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    } catch {
      // Ignore storage access restrictions
    }
    if (typeof document !== "undefined") {
      document.documentElement.lang = currentLocaleOption.htmlLang;
    }
  }, [locale, currentLocaleOption.htmlLang]);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
  }, []);

  const t = useCallback(
    (key: TranslationKey, params?: Record<string, string | number>) => {
      const template = DICTIONARIES[locale][key] ?? DICTIONARIES.en[key] ?? key;
      if (!params) return template;
      return template.replace(/\{(\w+)\}/g, (_, token: string) =>
        Object.prototype.hasOwnProperty.call(params, token)
          ? String(params[token])
          : `{${token}}`
      );
    },
    [locale]
  );

  return (
    <I18nContext.Provider
      value={{ locale, currentLocaleOption, setLocale, t }}
    >
      {children}
    </I18nContext.Provider>
  );
};

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error("useI18n must be used within an I18nProvider");
  }
  return ctx;
}

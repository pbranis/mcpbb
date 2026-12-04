/**
 * Tiny i18n: flat key → string dictionaries, {name} placeholders.
 * English is the source; other locales fall back to it key by key.
 */
import { en } from "../locales/en.js";
import { cs } from "../locales/cs.js";
import { de } from "../locales/de.js";
import { es } from "../locales/es.js";
import { fr } from "../locales/fr.js";
import { pt } from "../locales/pt.js";
import { ko } from "../locales/ko.js";
import { ja } from "../locales/ja.js";

export type Dict = Record<keyof typeof en, string>;
const LOCALES: Record<string, Partial<Dict>> = { en, cs, de, es, fr, pt, ko, ja };
export const SUPPORTED_LOCALES = Object.keys(LOCALES);
/** Each language's name in that language, for language pickers. */
export const LANG_NAMES: Record<string, string> = { en: "English", cs: "Čeština", de: "Deutsch", es: "Español", fr: "Français", pt: "Português", ko: "한국어", ja: "日本語" };
/** Region used for date formats. */
const DATE_LOCALE: Record<string, string> = { en: "en-GB", cs: "cs-CZ", de: "de-DE", es: "es-ES", fr: "fr-FR", pt: "pt-BR", ko: "ko-KR", ja: "ja-JP" };
export type MsgKey = keyof typeof en;

const lookup = (locale: string, key: string): string | undefined => (LOCALES[locale] as any)?.[key] ?? (en as any)[key];

export function t(locale: string, key: MsgKey | string, params?: Record<string, string | number>): string {
  let s: string | undefined;
  // plural forms: "<key>_one", "<key>_few", … chosen by Intl.PluralRules when params.n is a number
  if (typeof params?.n === "number") {
    const cat = new Intl.PluralRules(locale).select(params.n);
    s = (LOCALES[locale] as any)?.[`${key}_${cat}`] ?? (locale === "en" || !(LOCALES[locale] as any)?.[key] ? (en as any)[`${key}_${cat}`] : undefined);
  }
  s ??= lookup(locale, key) ?? key;
  return params ? s.replace(/\{(\w+)\}/g, (m: string, k: string) => (params[k] !== undefined ? String(params[k]) : m)) : s;
}

export function pickLocale(acceptLanguage: string | null | undefined, fallback: string): string {
  for (const part of (acceptLanguage ?? "").split(",")) {
    const tag = part.split(";")[0].trim().toLowerCase().split("-")[0];
    if (tag && LOCALES[tag]) return tag;
  }
  return LOCALES[fallback] ? fallback : "en";
}

export type T = (key: MsgKey | string, params?: Record<string, string | number>) => string;
export const translator = (locale: string): T => (key, params) => t(locale, key, params);

export function formatDate(locale: string, ts: number, withTime = true): string {
  const d = new Date(ts * 1000);
  return new Intl.DateTimeFormat(DATE_LOCALE[locale] ?? "en-GB", {
    year: "numeric", month: "short", day: "numeric",
    ...(withTime ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" as const } : {}),
    timeZone: "UTC",
  }).format(d) + (withTime ? " UTC" : "");
}

export function relativeTime(locale: string, ts: number, nowTs = Math.floor(Date.now() / 1000)): string {
  const diff = ts - nowTs;
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  const abs = Math.abs(diff);
  if (abs < 60) return rtf.format(Math.round(diff), "second");
  if (abs < 3600) return rtf.format(Math.round(diff / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(diff / 3600), "hour");
  if (abs < 86400 * 30) return rtf.format(Math.round(diff / 86400), "day");
  return formatDate(locale, ts, false);
}

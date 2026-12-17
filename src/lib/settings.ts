/**
 * Board settings stored in the database and editable in the admin panel.
 */
import type { Db } from "../db/index.js";

export const SETTING_DEFAULTS = {
  "board.title": "mcpBB",
  "board.description": "A discussion forum",
  "board.locale": "en",
  "board.announcement": "",
  "board.footer_note": "",
  "registration.open": "1",
  /** first N posts of a new member wait for approval (0 = off) */
  "moderation.premoderate_posts": "1",
  /** comma separated emails notified about posts waiting for approval and reports */
  "moderation.notify": "",
  "posts.per_page": "25",
  "topics.per_page": "30",
  "posts.edit_window_minutes": "0",
  "flood.seconds": "30",
  /** spam filter: posts by members who are not trusted yet scoring at least this are held as spam (0 = off) */
  "spam.hold_score": "50",
  /** link hosts that never count as spam (besides the board's own and the built-in scholarly/code/file hosts) */
  "spam.allow_domains": "",
  /** extra e-mail domains refused at registration, comma or space separated */
  "registration.blocked_domains": "",
  /** proof of work on the registration form, in bits (0 = off); 17 ≈ a fraction of a second in a browser */
  "registration.pow_bits": "17",
  /** private messages between members */
  "messages.enabled": "1",
  /** signatures under posts of trusted members */
  "signatures.enabled": "1",
  /** members may upload a profile picture */
  "avatars.enabled": "1",
} as const;

/** Board texts that may have a translation per interface language, stored as "<key>.<locale>". */
export const LOCALIZED_SETTINGS = ["board.title", "board.description", "board.announcement", "board.footer_note"] as const;
export type LocalizedSetting = (typeof LOCALIZED_SETTINGS)[number];

export type SettingKey = keyof typeof SETTING_DEFAULTS;

export class Settings {
  private cache: Map<string, string> | null = null;
  constructor(private db: Db) {}

  private load(): Map<string, string> {
    if (!this.cache) {
      this.cache = new Map(this.db.all<{ key: string; value: string }>("SELECT key, value FROM settings").map((r) => [r.key, r.value]));
    }
    return this.cache;
  }

  get(key: SettingKey): string {
    return this.load().get(key) ?? SETTING_DEFAULTS[key];
  }

  int(key: SettingKey): number {
    const n = parseInt(this.get(key), 10);
    return Number.isFinite(n) ? n : parseInt(SETTING_DEFAULTS[key], 10);
  }

  bool(key: SettingKey): boolean {
    return this.get(key) === "1";
  }

  set(key: SettingKey, value: string): void {
    this.db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
    this.cache = null;
  }

  /** Translation of a board text, "" when there is none. */
  translation(key: LocalizedSetting, locale: string): string {
    return this.load().get(`${key}.${locale}`) ?? "";
  }

  /** Sets (or with an empty value removes) the translation of a board text. */
  setTranslation(key: LocalizedSetting, locale: string, value: string): void {
    const k = `${key}.${locale}`;
    if (value) this.db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", k, value);
    else this.db.run("DELETE FROM settings WHERE key = ?", k);
    this.cache = null;
  }

  /** The board text in the given language: its translation, or the original. */
  localized(key: LocalizedSetting, locale: string): string {
    return (locale !== this.get("board.locale") && this.translation(key, locale)) || this.get(key);
  }

  all(): Record<SettingKey, string> {
    const out = {} as Record<SettingKey, string>;
    for (const k of Object.keys(SETTING_DEFAULTS) as SettingKey[]) out[k] = this.get(k);
    return out;
  }

  invalidate(): void {
    this.cache = null;
  }
}

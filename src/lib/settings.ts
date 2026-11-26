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
} as const;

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

  all(): Record<SettingKey, string> {
    const out = {} as Record<SettingKey, string>;
    for (const k of Object.keys(SETTING_DEFAULTS) as SettingKey[]) out[k] = this.get(k);
    return out;
  }

  invalidate(): void {
    this.cache = null;
  }
}

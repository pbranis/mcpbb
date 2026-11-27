/**
 * Translations of board texts — forum and category names and descriptions —
 * for interface languages other than the board's own (setting board.locale).
 * They are stored as JSON on the row, {"cs": {"name": "…", "description": "…"}};
 * a missing translation shows the original. Board title, description,
 * announcement and footer note are translated through Settings.localized().
 */
import type { Ctx } from "./types.js";

export type Texts = Record<string, { name?: string; description?: string }>;

export function parseTexts(json: string | null | undefined): Texts {
  try {
    const v = JSON.parse(json || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** Keeps only non-empty strings, so an emptied field falls back to the original again. */
export function cleanTexts(texts: Texts): Texts {
  const out: Texts = {};
  for (const [loc, v] of Object.entries(texts)) {
    const name = String(v?.name ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    const description = String(v?.description ?? "").trim().slice(0, 2000);
    if (name || description) out[loc] = { ...(name ? { name } : {}), ...(description ? { description } : {}) };
  }
  return out;
}

type Named = { id: number; name: string; description?: string | null };

/** Per-request view of the board texts in one language. Loads the translations lazily, once. */
export class Labels {
  private forums?: Map<number, Texts>;
  private cats?: Map<number, Texts>;
  readonly original: boolean;

  constructor(private ctx: Ctx, readonly locale: string) {
    this.original = locale === ctx.settings.get("board.locale");
  }

  private table(kind: "forums" | "categories"): Map<number, Texts> {
    return new Map(
      this.ctx.db.all<{ id: number; i18n: string }>(`SELECT id, i18n FROM ${kind} WHERE i18n <> '{}'`).map((r) => [r.id, parseTexts(r.i18n)]),
    );
  }

  private pick(kind: "forums" | "categories", id: number, field: "name" | "description"): string | undefined {
    if (this.original) return undefined;
    const map = kind === "forums" ? (this.forums ??= this.table("forums")) : (this.cats ??= this.table("categories"));
    return map.get(id)?.[this.locale]?.[field] || undefined;
  }

  forumName(f: Named): string;
  forumName(id: number, original: string): string;
  forumName(a: Named | number, original?: string): string {
    const [id, name] = typeof a === "number" ? [a, original ?? ""] : [a.id, a.name];
    return this.pick("forums", id, "name") ?? name;
  }

  forumDescription(f: Named): string {
    return this.pick("forums", f.id, "description") ?? (f.description ?? "");
  }

  categoryName(c: Named): string {
    return this.pick("categories", c.id, "name") ?? c.name;
  }

  board(key: "board.title" | "board.description" | "board.announcement" | "board.footer_note"): string {
    return this.ctx.settings.localized(key, this.locale);
  }
}

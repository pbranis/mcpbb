import { now } from "../db/index.js";
import type { Ctx, User, Via } from "./types.js";

export function audit(ctx: Ctx, actor: User | null, via: Via, action: string, target?: string, detail?: unknown): void {
  ctx.db.run(
    "INSERT INTO audit_log (at, user_id, actor, via, action, target, detail) VALUES (?, ?, ?, ?, ?, ?, ?)",
    now(), actor?.id ?? null, actor?.username ?? "system", via, action, target ?? null,
    detail === undefined ? null : typeof detail === "string" ? detail : JSON.stringify(detail),
  );
}

export function listAudit(ctx: Ctx, opts: { limit?: number; before?: number; via?: Via } = {}) {
  const limit = Math.min(opts.limit ?? 100, 500);
  const where: string[] = [];
  const params: any[] = [];
  if (opts.before) { where.push("id < ?"); params.push(opts.before); }
  if (opts.via) { where.push("via = ?"); params.push(opts.via); }
  return ctx.db.all(
    `SELECT * FROM audit_log ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`,
    ...params, limit,
  );
}

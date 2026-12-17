/**
 * File attachments. The type is decided by the file's first bytes, never by
 * the browser-supplied MIME type or extension.
 */
import { mkdirSync, writeFileSync, unlinkSync, existsSync } from "node:fs";
import { join } from "node:path";
import { now } from "../db/index.js";
import { randomToken } from "../lib/util.js";
import { ForumError, isMod, type Ctx, type User } from "./types.js";

export interface Attachment {
  id: number;
  post_id: number | null;
  user_id: number | null;
  filename: string;
  stored_name: string;
  mime: string;
  size: number;
  is_image: number;
  downloads: number;
  created_at: number;
}

export const EXT: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp",
  "application/pdf": "pdf", "application/zip": "zip", "application/x-7z-compressed": "7z", "text/plain": "txt",
};

export function sniffMime(b: Uint8Array): string | null {
  const s = (o: number, ...bytes: number[]) => bytes.every((x, i) => b[o + i] === x);
  if (s(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (s(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (s(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (s(0, 0x52, 0x49, 0x46, 0x46) && s(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  if (s(0, 0x25, 0x50, 0x44, 0x46, 0x2d)) return "application/pdf";
  if (s(0, 0x50, 0x4b, 0x03, 0x04) || s(0, 0x50, 0x4b, 0x05, 0x06)) return "application/zip";
  if (s(0, 0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c)) return "application/x-7z-compressed";
  // plain text: valid UTF-8 without NUL bytes in the first 8 KB
  const head = b.subarray(0, 8192);
  if (!head.includes(0)) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(head.length < b.length ? trimPartialUtf8(head) : head);
      return "text/plain";
    } catch {
      /* binary */
    }
  }
  return null;
}

function trimPartialUtf8(b: Uint8Array): Uint8Array {
  let end = b.length;
  for (let i = 1; i <= 3 && end - i >= 0; i++) {
    const c = b[end - i];
    if ((c & 0xc0) === 0x80) continue;
    if (c >= 0xc0) end -= i;
    break;
  }
  return b.subarray(0, end);
}

export function cleanFilename(name: string, ext: string): string {
  const base = name.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f"<>|:*?]+/g, "").trim().slice(0, 120) || `file.${ext}`;
  return base.toLowerCase().endsWith(`.${ext}`) || (ext === "jpg" && /\.jpe?g$/i.test(base)) ? base : `${base}.${ext}`;
}

export function saveUpload(ctx: Ctx, actor: User, file: { name: string; bytes: Uint8Array }): Attachment {
  if (actor.status !== "active") throw new ForumError("forbidden", "account_inactive");
  if (file.bytes.length === 0) throw new ForumError("invalid", "upload_empty");
  if (file.bytes.length > ctx.config.uploads.maxBytes) throw new ForumError("invalid", "upload_too_large");
  const mime = sniffMime(file.bytes);
  if (!mime || !ctx.config.uploads.types.includes(mime)) throw new ForumError("invalid", "upload_type");
  // daily quota per member (moderators unlimited)
  if (!isMod(actor)) {
    const today = ctx.db.value<number>("SELECT COALESCE(SUM(size), 0) FROM attachments WHERE user_id = ? AND created_at > ?", actor.id, now() - 86400) ?? 0;
    if (today + file.bytes.length > ctx.config.uploads.maxBytes * 5) throw new ForumError("rate_limited", "upload_quota");
  }
  const ext = EXT[mime];
  const d = new Date();
  const dir = `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  const stored = `${dir}/${randomToken(12)}.${ext}`;
  mkdirSync(join(ctx.config.uploadsDir, dir), { recursive: true });
  writeFileSync(join(ctx.config.uploadsDir, stored), file.bytes);
  const id = ctx.db.run(
    "INSERT INTO attachments (user_id, filename, stored_name, mime, size, is_image, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    actor.id, cleanFilename(file.name, ext), stored, mime, file.bytes.length, mime.startsWith("image/") ? 1 : 0, now(),
  ).lastInsertRowid;
  return ctx.db.get<Attachment>("SELECT * FROM attachments WHERE id = ?", id)!;
}

export function attachToPost(ctx: Ctx, actor: User, postId: number, ids: number[]): void {
  for (const id of ids.slice(0, 20)) {
    ctx.db.run("UPDATE attachments SET post_id = ? WHERE id = ? AND user_id = ? AND post_id IS NULL", postId, id, actor.id);
  }
}

export function removeAttachment(ctx: Ctx, actor: User, id: number): void {
  const a = ctx.db.get<Attachment>("SELECT * FROM attachments WHERE id = ?", id);
  if (!a) return;
  if (a.user_id !== actor.id && !isMod(actor)) throw new ForumError("forbidden", "forbidden");
  ctx.db.run("DELETE FROM attachments WHERE id = ?", id);
  const f = join(ctx.config.uploadsDir, a.stored_name);
  if (existsSync(f)) unlinkSync(f);
}

export function attachmentsFor(ctx: Ctx, postIds: number[]): Map<number, Attachment[]> {
  const out = new Map<number, Attachment[]>();
  if (postIds.length === 0) return out;
  const rows = ctx.db.all<Attachment>(`SELECT * FROM attachments WHERE post_id IN (${postIds.map(() => "?").join(",")}) ORDER BY id`, ...postIds);
  for (const r of rows) {
    const list = out.get(r.post_id!) ?? [];
    list.push(r);
    out.set(r.post_id!, list);
  }
  return out;
}

export function getAttachment(ctx: Ctx, id: number): Attachment | undefined {
  return ctx.db.get<Attachment>("SELECT * FROM attachments WHERE id = ?", id);
}

/** Deletes uploads that were never attached to a post (abandoned forms). */
export function purgeOrphanUploads(ctx: Ctx, olderThan = 86400): number {
  const rows = ctx.db.all<Attachment>("SELECT * FROM attachments WHERE post_id IS NULL AND created_at < ?", now() - olderThan);
  for (const a of rows) {
    ctx.db.run("DELETE FROM attachments WHERE id = ?", a.id);
    const f = join(ctx.config.uploadsDir, a.stored_name);
    if (existsSync(f)) unlinkSync(f);
  }
  return rows.length;
}

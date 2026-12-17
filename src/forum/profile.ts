/**
 * Signatures and avatars. A signature is a few lines of Markdown shown under
 * the member's posts (only once they are trusted, so new accounts cannot use
 * it for links). An avatar is a small image stored under uploads/avatars/.
 */
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderMarkdown } from "../lib/markdown.js";
import { randomToken } from "../lib/util.js";
import { EXT, sniffMime } from "./attachments.js";
import { ForumError, type Ctx, type User } from "./types.js";

export const SIGNATURE_LIMITS = { chars: 500, lines: 5 };
export const AVATAR_MAX_BYTES = 256 * 1024;
const AVATAR_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

export function cleanSignature(text: string): string | null {
  const s = text.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!s) return null;
  if (s.length > SIGNATURE_LIMITS.chars) throw new ForumError("invalid", "signature_long");
  if (s.split("\n").length > SIGNATURE_LIMITS.lines) throw new ForumError("invalid", "signature_lines");
  return s;
}

export function setSignature(ctx: Ctx, user: User, text: string): void {
  const s = cleanSignature(text);
  ctx.db.run("UPDATE users SET signature = ?, signature_html = ? WHERE id = ?", s, s ? renderMarkdown(s) : null, user.id);
}

export const avatarsDir = (ctx: Ctx) => join(ctx.config.uploadsDir, "avatars");
export const avatarUrl = (file: string | null | undefined) => (file ? `/avatars/${file}` : null);

/** Stores an avatar image for a user (replacing the old one) and returns its file name. */
export function saveAvatar(ctx: Ctx, userId: number, bytes: Uint8Array): string {
  if (bytes.length === 0) throw new ForumError("invalid", "upload_empty");
  if (bytes.length > AVATAR_MAX_BYTES) throw new ForumError("invalid", "avatar_too_large");
  const mime = sniffMime(bytes);
  if (!mime || !AVATAR_TYPES.includes(mime)) throw new ForumError("invalid", "avatar_type");
  const dir = avatarsDir(ctx);
  mkdirSync(dir, { recursive: true });
  const file = `${userId}-${randomToken(6)}.${EXT[mime]}`;
  writeFileSync(join(dir, file), bytes);
  removeAvatarFile(ctx, ctx.db.value<string>("SELECT avatar FROM users WHERE id = ?", userId));
  ctx.db.run("UPDATE users SET avatar = ? WHERE id = ?", file, userId);
  return file;
}

export function removeAvatar(ctx: Ctx, userId: number): void {
  removeAvatarFile(ctx, ctx.db.value<string>("SELECT avatar FROM users WHERE id = ?", userId));
  ctx.db.run("UPDATE users SET avatar = NULL WHERE id = ?", userId);
}

function removeAvatarFile(ctx: Ctx, file: string | null | undefined): void {
  if (!file || !/^[\w.-]+$/.test(file)) return;
  const p = join(avatarsDir(ctx), file);
  if (existsSync(p)) unlinkSync(p);
}

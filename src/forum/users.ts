import { now } from "../db/index.js";
import { isDisposable } from "../lib/disposable.js";
import { hashPassword, verifyPassword, verifyPasswordAsync } from "../lib/password.js";
import { EMAIL_RE, USERNAME_RE } from "../lib/util.js";
import { audit } from "./audit.js";
import { ForumError, type Ctx, type Role, type User, type Via } from "./types.js";

export const MCP_SCOPES = ["forum.read", "forum.write", "forum.moderate"] as const;
export type McpScope = (typeof MCP_SCOPES)[number];

export function getUser(ctx: Ctx, id: number): User | undefined {
  return ctx.db.get<User>("SELECT * FROM users WHERE id = ?", id);
}

export function getUserByName(ctx: Ctx, username: string): User | undefined {
  return ctx.db.get<User>("SELECT * FROM users WHERE username = ?", username);
}

export function getUserByEmail(ctx: Ctx, email: string): User | undefined {
  return ctx.db.get<User>("SELECT * FROM users WHERE email = ?", email.trim());
}

export function findLogin(ctx: Ctx, login: string): User | undefined {
  const l = login.trim();
  return l.includes("@") ? getUserByEmail(ctx, l) ?? getUserByName(ctx, l) : getUserByName(ctx, l);
}

export function isBanned(ctx: Ctx, kind: "email" | "ip" | "username", value: string | null | undefined): boolean {
  if (!value) return false;
  const t = now();
  if (kind === "email") {
    const v = value.trim().toLowerCase();
    const domain = v.split("@")[1] ?? "";
    // a ban value of "@example.com" or "example.com" covers the whole domain
    return !!ctx.db.get(
      "SELECT 1 FROM bans WHERE kind = 'email' AND (value = ? OR value = ? OR value = ?) AND (expires_at IS NULL OR expires_at > ?)",
      v, "@" + domain, domain, t,
    );
  }
  if (kind === "ip") {
    // PunBB stored space separated lists and prefixes ("192.168.")
    const rows = ctx.db.all<{ value: string }>("SELECT value FROM bans WHERE kind = 'ip' AND (expires_at IS NULL OR expires_at > ?)", t);
    return rows.some((r) => r.value.split(/\s+/).some((p) => p && (value === p || (p.endsWith(".") || p.endsWith(":") ? value.startsWith(p) : false))));
  }
  return !!ctx.db.get("SELECT 1 FROM bans WHERE kind = 'username' AND value = ? AND (expires_at IS NULL OR expires_at > ?)", value.trim(), t);
}

export function validateUsername(ctx: Ctx, username: string): string {
  const u = username.trim().replace(/\s+/g, " ");
  if (!USERNAME_RE.test(u)) throw new ForumError("invalid", "username_invalid");
  if (/^(guest|admin|administrator|moderator|system|mcp)$/i.test(u)) throw new ForumError("invalid", "username_reserved");
  if (getUserByName(ctx, u)) throw new ForumError("conflict", "username_taken");
  if (isBanned(ctx, "username", u)) throw new ForumError("forbidden", "username_banned");
  return u;
}

export function validateEmail(ctx: Ctx, email: string, exceptUserId?: number): string {
  const e = email.trim();
  if (!EMAIL_RE.test(e) || e.length > 200) throw new ForumError("invalid", "email_invalid");
  const other = getUserByEmail(ctx, e);
  if (other && other.id !== exceptUserId) throw new ForumError("conflict", "email_taken");
  if (isBanned(ctx, "email", e)) throw new ForumError("forbidden", "email_banned");
  if (isDisposable(e, ctx.settings.get("registration.blocked_domains").split(/[\s,;]+/))) throw new ForumError("invalid", "email_disposable");
  return e;
}

export function validatePassword(password: string): void {
  if (password.length < 8) throw new ForumError("invalid", "password_short");
  if (password.length > 200) throw new ForumError("invalid", "password_long");
}

export function createUser(
  ctx: Ctx,
  data: { username: string; email: string | null; password?: string; emailVerified?: boolean; role?: Role; status?: User["status"]; locale?: string | null },
): User {
  const username = validateUsername(ctx, data.username);
  const email = data.email ? validateEmail(ctx, data.email) : null;
  if (data.password !== undefined) validatePassword(data.password);
  const r = ctx.db.run(
    `INSERT INTO users (username, email, email_verified, password_hash, role, status, trusted, locale, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    username, email, data.emailVerified ? 1 : 0, data.password ? hashPassword(data.password) : null,
    data.role ?? "member", data.status ?? "active", data.role === "admin" ? 1 : 0, data.locale ?? null, now(),
  );
  return getUser(ctx, r.lastInsertRowid)!;
}

export function authenticate(ctx: Ctx, login: string, password: string): User {
  const user = findLogin(ctx, login);
  const v = verifyPassword(password, user?.password_hash);
  if (!user || !v.ok) throw new ForumError("unauthorized", "login_failed");
  if (user.status === "deleted") throw new ForumError("unauthorized", "login_failed");
  if (user.status === "banned") throw new ForumError("forbidden", "account_banned");
  if (v.rehash) ctx.db.run("UPDATE users SET password_hash = ? WHERE id = ?", hashPassword(password), user.id);
  return user;
}

export async function authenticateAsync(ctx: Ctx, login: string, password: string): Promise<User> {
  const user = findLogin(ctx, login);
  // unknown users still cost one scrypt, so response time does not reveal which names exist
  const v = await verifyPasswordAsync(password, user?.password_hash ?? DUMMY_HASH);
  if (!user || !v.ok || user.status === "deleted") throw new ForumError("unauthorized", "login_failed");
  if (user.status === "banned") throw new ForumError("forbidden", "account_banned");
  if (v.rehash) ctx.db.run("UPDATE users SET password_hash = ? WHERE id = ?", hashPassword(password), user.id);
  return user;
}

const DUMMY_HASH = hashPassword("dummy password for timing");

export function setPassword(ctx: Ctx, userId: number, password: string): void {
  validatePassword(password);
  ctx.db.run("UPDATE users SET password_hash = ? WHERE id = ?", hashPassword(password), userId);
  // sign out everywhere else
  ctx.db.run("DELETE FROM sessions WHERE user_id = ?", userId);
}

export function touchUser(ctx: Ctx, userId: number): void {
  ctx.db.run("UPDATE users SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)", now(), userId, now() - 300);
}

export function mcpScopesOf(user: User): Set<McpScope> {
  const s = new Set<McpScope>();
  if (user.status !== "active") return s;
  for (const p of user.mcp_scopes.split(/\s+/)) if ((MCP_SCOPES as readonly string[]).includes(p)) s.add(p as McpScope);
  // moderation through MCP requires the moderator role as well
  if (!(user.role === "admin" || user.role === "moderator")) s.delete("forum.moderate");
  return s;
}

export interface UserAdminUpdate {
  role?: Role;
  status?: User["status"];
  title?: string | null;
  is_staff?: boolean;
  trusted?: boolean;
  mcp_scopes?: string[];
  admin_note?: string | null;
}

export function adminUpdateUser(ctx: Ctx, actor: User, via: Via, userId: number, u: UserAdminUpdate): User {
  const user = getUser(ctx, userId);
  if (!user) throw new ForumError("not_found", "user_not_found");
  if (actor.role !== "admin") {
    // moderators may only ban/unban members and set titles
    if (user.role !== "member" || u.role !== undefined || u.mcp_scopes !== undefined || u.is_staff !== undefined) {
      throw new ForumError("forbidden", "forbidden");
    }
  }
  if (user.id === actor.id && (u.role && u.role !== user.role || u.status && u.status !== "active")) {
    throw new ForumError("invalid", "cannot_demote_self");
  }
  const sets: string[] = [];
  const params: any[] = [];
  const set = (col: string, v: any) => { sets.push(`${col} = ?`); params.push(v); };
  if (u.role) set("role", u.role);
  if (u.status) set("status", u.status);
  if (u.title !== undefined) set("title", u.title?.trim() || null);
  if (u.is_staff !== undefined) set("is_staff", u.is_staff ? 1 : 0);
  if (u.trusted !== undefined) set("trusted", u.trusted ? 1 : 0);
  if (u.mcp_scopes !== undefined) set("mcp_scopes", u.mcp_scopes.filter((s) => (MCP_SCOPES as readonly string[]).includes(s)).join(" "));
  if (u.admin_note !== undefined) set("admin_note", u.admin_note);
  if (sets.length) {
    ctx.db.run(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`, ...params, userId);
    if (u.status === "banned" || u.status === "deleted") ctx.db.run("DELETE FROM sessions WHERE user_id = ?", userId);
    if (u.mcp_scopes !== undefined || u.status) {
      // narrowing MCP rights takes effect immediately for existing grants
      const allowed = mcpScopesOf(getUser(ctx, userId)!);
      for (const g of ctx.db.all<{ id: string; scopes: string }>("SELECT id, scopes FROM oauth_grants WHERE user_id = ? AND revoked_at IS NULL", userId)) {
        const keep = g.scopes.split(" ").filter((s) => allowed.has(s as McpScope));
        if (keep.length === 0) ctx.db.run("UPDATE oauth_grants SET revoked_at = ? WHERE id = ?", now(), g.id);
        else ctx.db.run("UPDATE oauth_grants SET scopes = ? WHERE id = ?", keep.join(" "), g.id);
      }
    }
    audit(ctx, actor, via, "user.update", `user:${userId}`, u);
  }
  return getUser(ctx, userId)!;
}

export function listUsers(ctx: Ctx, opts: { q?: string; role?: Role; status?: User["status"]; limit?: number; offset?: number } = {}) {
  const where: string[] = [];
  const params: any[] = [];
  if (opts.q) { where.push("(username LIKE ? OR email LIKE ?)"); params.push(`%${opts.q}%`, `%${opts.q}%`); }
  if (opts.role) { where.push("role = ?"); params.push(opts.role); }
  if (opts.status) { where.push("status = ?"); params.push(opts.status); }
  const w = where.length ? "WHERE " + where.join(" AND ") : "";
  const total = ctx.db.value<number>(`SELECT COUNT(*) FROM users ${w}`, ...params) ?? 0;
  const rows = ctx.db.all<User>(
    `SELECT * FROM users ${w} ORDER BY id DESC LIMIT ? OFFSET ?`, ...params, opts.limit ?? 50, opts.offset ?? 0,
  );
  return { total, rows };
}

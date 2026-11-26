/**
 * Connected apps (OAuth grants) and personal API tokens, for the profile page.
 */
import { now } from "../db/index.js";
import { audit } from "../forum/audit.js";
import { mcpScopesOf, type McpScope } from "../forum/users.js";
import { ForumError, type Ctx, type User } from "../forum/types.js";
import { newToken, PREFIX, revokeGrant as revokeGrantById, sha256 } from "./oauth.js";

export interface GrantInfo {
  id: string;
  client_id: string;
  client_name: string;
  scopes: string[];
  created_at: number;
  last_used_at: number | null;
}

export function listGrants(ctx: Ctx, userId: number): GrantInfo[] {
  return ctx.db
    .all<{ id: string; client_id: string; client_name: string | null; scopes: string; created_at: number; last_used_at: number | null }>(
      `SELECT g.id, g.client_id, c.name AS client_name, g.scopes, g.created_at, g.last_used_at
         FROM oauth_grants g LEFT JOIN oauth_clients c ON c.id = g.client_id
        WHERE g.user_id = ? AND g.revoked_at IS NULL
        ORDER BY COALESCE(g.last_used_at, g.created_at) DESC`,
      userId,
    )
    .map((r) => ({ ...r, client_name: r.client_name || r.client_id, scopes: r.scopes.split(" ").filter(Boolean) }));
}

export function revokeGrant(ctx: Ctx, userId: number, grantId: string): void {
  const g = ctx.db.get<{ user_id: number }>("SELECT user_id FROM oauth_grants WHERE id = ? AND revoked_at IS NULL", grantId);
  if (!g || g.user_id !== userId) throw new ForumError("not_found", "not_found");
  revokeGrantById(ctx, grantId, "revoked by the user");
}

export interface ApiTokenInfo {
  id: number;
  name: string;
  scopes: string[];
  created_at: number;
  last_used_at: number | null;
  expires_at: number | null;
}

/** Creates a personal token; returns the secret, shown to the user exactly once. */
export function createApiToken(ctx: Ctx, user: User, name: string, scopes: string[], ttlDays?: number): string {
  const allowed = mcpScopesOf(user);
  const wanted = [...new Set(scopes)].filter((s) => allowed.has(s as McpScope));
  if (wanted.length === 0 || wanted.length !== new Set(scopes).size) throw new ForumError("forbidden", "forbidden");
  const label = name.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 80);
  if (!label) throw new ForumError("invalid", "name_empty");
  const active = ctx.db.value<number>("SELECT COUNT(*) FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL", user.id) ?? 0;
  if (active >= 20) throw new ForumError("rate_limited", "rate_limited");
  const secret = newToken(PREFIX.personal);
  const id = ctx.db.run(
    "INSERT INTO api_tokens (token_hash, user_id, name, scopes, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    sha256(secret), user.id, label, wanted.join(" "), now(), ttlDays ? now() + ttlDays * 86400 : null,
  ).lastInsertRowid;
  audit(ctx, user, "web", "api_token.create", `api_token:${id}`, { name: label, scopes: wanted });
  return secret;
}

export function listApiTokens(ctx: Ctx, userId: number): ApiTokenInfo[] {
  return ctx.db
    .all<{ id: number; name: string; scopes: string; created_at: number; last_used_at: number | null; expires_at: number | null }>(
      `SELECT id, name, scopes, created_at, last_used_at, expires_at FROM api_tokens
        WHERE user_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY id DESC`,
      userId, now(),
    )
    .map((r) => ({ ...r, scopes: r.scopes.split(" ").filter(Boolean) }));
}

export function revokeApiToken(ctx: Ctx, userId: number, id: number): void {
  const r = ctx.db.run("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL", now(), id, userId);
  if (r.changes === 0) throw new ForumError("not_found", "not_found");
  ctx.db.run("INSERT INTO audit_log (at, user_id, actor, via, action, target) SELECT ?, id, username, 'web', 'api_token.revoke', ? FROM users WHERE id = ?", now(), `api_token:${id}`, userId);
}

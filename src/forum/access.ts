/**
 * Who may read which forum, and who moderates it.
 *
 * A forum is public, open to signed-in members, or open to the members of its
 * groups. Admins and moderators (role) read and moderate every forum; members
 * listed in forum_moderators read and moderate their forums. A subforum is
 * readable only when its parent is, so a private section hides everything
 * under it.
 */
import { ForumError, isAdmin, isMod, type Ctx, type Forum, type User } from "./types.js";

type ForumRow = Pick<Forum, "id" | "parent_id" | "access">;

const active = (u: User | null | undefined): u is User => !!u && u.status === "active";

/** Forums the user moderates without being a moderator of the whole board. */
export function moderatedForumIds(ctx: Ctx, user: User | null | undefined): Set<number> {
  if (!active(user)) return new Set();
  return new Set(ctx.db.all<{ forum_id: number }>("SELECT forum_id FROM forum_moderators WHERE user_id = ?", user.id).map((r) => r.forum_id));
}

/** True for board moderators and admins, and for moderators of this forum. */
export function canModerate(ctx: Ctx, user: User | null | undefined, forumId: number): boolean {
  if (isMod(user)) return true;
  if (!active(user)) return false;
  return !!ctx.db.get("SELECT 1 FROM forum_moderators WHERE user_id = ? AND forum_id = ?", user.id, forumId);
}

/** True when the user moderates at least one forum (or the whole board). */
export function moderatesAnything(ctx: Ctx, user: User | null | undefined): boolean {
  return isMod(user) || moderatedForumIds(ctx, user).size > 0;
}

/**
 * Ids of the forums the viewer may read, or null when that is every forum
 * (the common case: no private forums, or an admin/moderator).
 */
export function readableForumIds(ctx: Ctx, viewer: User | null | undefined): Set<number> | null {
  if (isMod(viewer)) return null;
  const forums = ctx.db.all<ForumRow>("SELECT id, parent_id, access FROM forums");
  if (forums.every((f) => f.access === "public")) return null;
  const member = active(viewer);
  const groups = member
    ? new Set(ctx.db.all<{ forum_id: number }>(
        "SELECT DISTINCT fg.forum_id FROM forum_groups fg JOIN group_members gm ON gm.group_id = fg.group_id WHERE gm.user_id = ?", viewer.id,
      ).map((r) => r.forum_id))
    : new Set<number>();
  const moderated = moderatedForumIds(ctx, viewer);
  const own = (f: ForumRow) =>
    moderated.has(f.id) || f.access === "public" || (member && (f.access === "members" || (f.access === "groups" && groups.has(f.id))));
  const byId = new Map(forums.map((f) => [f.id, f]));
  const out = new Set<number>();
  for (const f of forums) {
    let ok = true;
    const seen = new Set<number>();
    for (let cur: ForumRow | undefined = f; cur && ok && !seen.has(cur.id); cur = cur.parent_id ? byId.get(cur.parent_id) : undefined) {
      seen.add(cur.id);
      // moderators of a subforum reach it even inside a section they cannot read
      if (moderated.has(f.id)) break;
      ok = own(cur);
    }
    if (ok) out.add(f.id);
  }
  return out;
}

/** SQL condition limiting `column` (a forum id) to forums the viewer may read. */
export function readableForumSql(ctx: Ctx, viewer: User | null | undefined, column: string): string {
  const ids = readableForumIds(ctx, viewer);
  if (ids === null) return "1";
  return ids.size ? `${column} IN (${[...ids].join(",")})` : "0";
}

export function canReadForum(ctx: Ctx, viewer: User | null | undefined, forumId: number): boolean {
  const ids = readableForumIds(ctx, viewer);
  return ids === null || ids.has(forumId);
}

/** Groups -------------------------------------------------------------------- */

export interface Group {
  id: number;
  name: string;
  description: string;
  created_at: number;
}

export function listGroups(ctx: Ctx): (Group & { members: number })[] {
  return ctx.db.all("SELECT g.*, (SELECT COUNT(*) FROM group_members m WHERE m.group_id = g.id) AS members FROM groups g ORDER BY g.name");
}

export function getGroup(ctx: Ctx, id: number): Group {
  const g = ctx.db.get<Group>("SELECT * FROM groups WHERE id = ?", id);
  if (!g) throw new ForumError("not_found", "not_found");
  return g;
}

export function saveGroup(ctx: Ctx, actor: User, data: { id?: number; name: string; description?: string }): number {
  if (!isAdmin(actor)) throw new ForumError("forbidden", "forbidden");
  const name = data.name.replace(/\s+/g, " ").trim().slice(0, 60);
  if (!name) throw new ForumError("invalid", "name_empty");
  const clash = ctx.db.value<number>("SELECT id FROM groups WHERE name = ?", name);
  if (clash && clash !== data.id) throw new ForumError("conflict", "group_exists");
  if (data.id) {
    ctx.db.run("UPDATE groups SET name = ?, description = ? WHERE id = ?", name, (data.description ?? "").trim(), data.id);
    return data.id;
  }
  return ctx.db.run("INSERT INTO groups (name, description, created_at) VALUES (?, ?, ?)", name, (data.description ?? "").trim(), Math.floor(Date.now() / 1000)).lastInsertRowid;
}

export function deleteGroup(ctx: Ctx, actor: User, id: number): void {
  if (!isAdmin(actor)) throw new ForumError("forbidden", "forbidden");
  ctx.db.run("DELETE FROM groups WHERE id = ?", id);
}

export function groupMembers(ctx: Ctx, groupId: number): { id: number; username: string; status: string }[] {
  return ctx.db.all("SELECT u.id, u.username, u.status FROM group_members m JOIN users u ON u.id = m.user_id WHERE m.group_id = ? ORDER BY u.username", groupId);
}

export function setGroupMember(ctx: Ctx, actor: User, groupId: number, userId: number, on: boolean): void {
  if (!isAdmin(actor)) throw new ForumError("forbidden", "forbidden");
  if (on) ctx.db.run("INSERT OR IGNORE INTO group_members (group_id, user_id) VALUES (?, ?)", groupId, userId);
  else ctx.db.run("DELETE FROM group_members WHERE group_id = ? AND user_id = ?", groupId, userId);
}

export function userGroups(ctx: Ctx, userId: number): Group[] {
  return ctx.db.all("SELECT g.* FROM groups g JOIN group_members m ON m.group_id = g.id WHERE m.user_id = ? ORDER BY g.name", userId);
}

export function forumGroupIds(ctx: Ctx, forumId: number): number[] {
  return ctx.db.all<{ group_id: number }>("SELECT group_id FROM forum_groups WHERE forum_id = ?", forumId).map((r) => r.group_id);
}

export function forumModerators(ctx: Ctx, forumId: number): { id: number; username: string }[] {
  return ctx.db.all("SELECT u.id, u.username FROM forum_moderators m JOIN users u ON u.id = m.user_id WHERE m.forum_id = ? ORDER BY u.username", forumId);
}

/**
 * Forums, topics and posts: the operations shared by the web UI, MCP and CLI.
 * Every function takes the acting user and checks permissions itself.
 */
import { scorePost } from "../lib/spam.js";
import { cleanTexts, type Texts } from "./l10n.js";
import { now } from "../db/index.js";
import { plainText, renderMarkdown } from "../lib/markdown.js";
import { slugify } from "../lib/util.js";
import { audit } from "./audit.js";
import { attachToPost } from "./attachments.js";
import { notifyModerators, notifyNewPost } from "./notify.js";
import { canModerate, moderatedForumIds, readableForumIds, readableForumSql } from "./access.js";
import { savePoll, type PollInput } from "./polls.js";
import { ForumError, isAdmin, isMod, type Ctx, type Forum, type ForumAccess, type Post, type Topic, type User, type Via } from "./types.js";

export const LIMITS = { subjectMin: 3, subjectMax: 120, bodyMax: 60_000 };

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export type ForumListRow = Forum & {
  last_topic_id: number | null; last_topic_subject: string | null; last_topic_slug: string | null; last_poster: string | null;
  /** readable subforums, one level down */
  children: ForumListRow[];
};

export interface CategoryWithForums {
  id: number | null;
  name: string;
  forums: ForumListRow[];
}

/** Forums the viewer may read: each category with its top-level forums, and their subforums in `children`. */
export function listCategories(ctx: Ctx, viewer: User | null): CategoryWithForums[] {
  const cats = ctx.db.all<{ id: number; name: string }>("SELECT id, name FROM categories ORDER BY position, id");
  const readable = readableForumIds(ctx, viewer);
  const forums = ctx.db.all<ForumListRow>(
    `SELECT f.*, t.id AS last_topic_id, t.subject AS last_topic_subject, t.slug AS last_topic_slug, p.author_name AS last_poster
       FROM forums f
       LEFT JOIN posts p ON p.id = f.last_post_id
       LEFT JOIN topics t ON t.id = p.topic_id
      ORDER BY f.position, f.id`,
  ).filter((f) => readable === null || readable.has(f.id));
  const byId = new Map(forums.map((f) => [f.id, f]));
  for (const f of forums) f.children = [];
  const top: ForumListRow[] = [];
  for (const f of forums) {
    const parent = f.parent_id ? byId.get(f.parent_id) : undefined;
    if (parent) parent.children.push(f);
    else top.push(f);
  }
  const out: CategoryWithForums[] = cats.map((c) => ({ id: c.id, name: c.name, forums: top.filter((f) => f.category_id === c.id) }));
  const orphans = top.filter((f) => !cats.some((c) => c.id === f.category_id));
  if (orphans.length) out.push({ id: null, name: "", forums: orphans });
  return out.filter((c) => c.forums.length > 0);
}

/** A forum by id, without any access check (internal use). */
export function forumById(ctx: Ctx, id: number): Forum {
  const f = ctx.db.get<Forum>("SELECT * FROM forums WHERE id = ?", id);
  if (!f) throw new ForumError("not_found", "forum_not_found");
  return f;
}

/** A forum the viewer may read; a private one looks like a missing one. */
export function getForum(ctx: Ctx, viewer: User | null, id: number): Forum {
  const f = forumById(ctx, id);
  const readable = readableForumIds(ctx, viewer);
  // guests are asked to sign in; members without access see nothing
  if (readable && !readable.has(f.id)) throw viewer ? new ForumError("not_found", "forum_not_found") : new ForumError("unauthorized", "login_required");
  return f;
}

/**
 * Forums the viewer may read in display order (category, then each forum
 * followed by its subforums), with their depth for indented pickers.
 */
export function listForums(ctx: Ctx, viewer: User | null): (Forum & { depth: number })[] {
  const readable = readableForumIds(ctx, viewer);
  const all = ctx.db.all<Forum>(
    "SELECT f.* FROM forums f LEFT JOIN categories c ON c.id = f.category_id ORDER BY c.position IS NULL, c.position, c.id, f.position, f.id",
  );
  const ids = new Set(all.map((f) => f.id));
  const kids = new Map<number | null, Forum[]>();
  for (const f of all) {
    const p = f.parent_id && ids.has(f.parent_id) && f.parent_id !== f.id ? f.parent_id : null;
    kids.set(p, [...(kids.get(p) ?? []), f]);
  }
  const out: (Forum & { depth: number })[] = [];
  const seen = new Set<number>();
  const walk = (parent: number | null, depth: number) => {
    for (const f of kids.get(parent) ?? []) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      if (readable === null || readable.has(f.id)) out.push({ ...f, depth });
      walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  // forums caught in a parent cycle (should not happen) still show up
  for (const f of all) if (!seen.has(f.id) && (readable === null || readable.has(f.id))) out.push({ ...f, depth: 0 });
  return out;
}

/** The forum and its ancestors, outermost first (for breadcrumbs). */
export function forumTrail(ctx: Ctx, forum: Forum): Forum[] {
  const out: Forum[] = [forum];
  const seen = new Set([forum.id]);
  let cur = forum;
  while (cur.parent_id && !seen.has(cur.parent_id)) {
    const p = ctx.db.get<Forum>("SELECT * FROM forums WHERE id = ?", cur.parent_id);
    if (!p) break;
    out.unshift(p);
    seen.add(p.id);
    cur = p;
  }
  return out;
}

/** Topics the viewer may see: readable forums; pending ones of their own; everything but deleted where they moderate. */
function visibleTopic(ctx: Ctx, viewer: User | null, alias = "t"): string {
  if (isMod(viewer)) return `${alias}.status <> 'deleted'`;
  const read = readableForumSql(ctx, viewer, `${alias}.forum_id`);
  if (!viewer) return `${read} AND ${alias}.status = 'visible'`;
  const own = `${alias}.status = 'visible' OR (${alias}.status = 'pending' AND ${alias}.user_id = ${Number(viewer.id)})`;
  const mods = [...moderatedForumIds(ctx, viewer)];
  const moderated = mods.length ? ` OR (${alias}.forum_id IN (${mods.join(",")}) AND ${alias}.status <> 'deleted')` : "";
  return `${read} AND (${own}${moderated})`;
}

/** Posts the viewer may see, assuming the topic itself is visible to them. */
function visiblePost(ctx: Ctx, viewer: User | null, alias = "p"): string {
  if (isMod(viewer)) return `${alias}.status IN ('visible', 'pending')`;
  if (!viewer) return `${alias}.status = 'visible'`;
  const own = `${alias}.status = 'visible' OR (${alias}.status = 'pending' AND ${alias}.user_id = ${Number(viewer.id)})`;
  const mods = [...moderatedForumIds(ctx, viewer)];
  const moderated = mods.length
    ? ` OR (${alias}.status = 'pending' AND ${alias}.topic_id IN (SELECT id FROM topics WHERE forum_id IN (${mods.join(",")})))`
    : "";
  return `(${own}${moderated})`;
}

export type TopicRow = Topic & { forum_name?: string; unread?: number; first_body?: string | null };

/** Topics of a forum, announcements of the whole board first. */
export function listTopics(ctx: Ctx, viewer: User | null, forumId: number, page: number, perPage: number) {
  const inForum = "(t.forum_id = ? OR t.sticky = 2)";
  const total = ctx.db.value<number>(`SELECT COUNT(*) FROM topics t WHERE ${inForum} AND ${visibleTopic(ctx, viewer)}`, forumId) ?? 0;
  const topics = ctx.db.all<TopicRow>(
    `SELECT t.*, f.name AS forum_name, SUBSTR(fp.body, 1, 400) AS first_body${viewer ? ", (r.last_post_id IS NULL OR r.last_post_id < t.last_post_id) AS unread" : ""}
       FROM topics t JOIN forums f ON f.id = t.forum_id LEFT JOIN posts fp ON fp.id = t.first_post_id
       ${viewer ? `LEFT JOIN topic_reads r ON r.topic_id = t.id AND r.user_id = ${Number(viewer.id)}` : ""}
      WHERE ${inForum} AND ${visibleTopic(ctx, viewer)}
      ORDER BY t.sticky DESC, t.last_post_at DESC
      LIMIT ? OFFSET ?`,
    forumId, perPage, (page - 1) * perPage,
  );
  return { total, topics };
}

/** Recently active topics across all forums. */
export function recentTopics(ctx: Ctx, viewer: User | null, opts: { limit?: number; offset?: number; unanswered?: boolean; since?: number } = {}) {
  const where = [visibleTopic(ctx, viewer)];
  const params: any[] = [];
  if (opts.unanswered) where.push("t.num_replies = 0");
  if (opts.since) { where.push("t.last_post_at > ?"); params.push(opts.since); }
  const w = where.join(" AND ");
  const total = ctx.db.value<number>(`SELECT COUNT(*) FROM topics t WHERE ${w}`, ...params) ?? 0;
  const topics = ctx.db.all<TopicRow>(
    `SELECT t.*, f.name AS forum_name, SUBSTR(fp.body, 1, 400) AS first_body${viewer ? ", (r.last_post_id IS NULL OR r.last_post_id < t.last_post_id) AS unread" : ""}
       FROM topics t JOIN forums f ON f.id = t.forum_id LEFT JOIN posts fp ON fp.id = t.first_post_id
       ${viewer ? `LEFT JOIN topic_reads r ON r.topic_id = t.id AND r.user_id = ${Number(viewer.id)}` : ""}
      WHERE ${w} ORDER BY t.last_post_at DESC LIMIT ? OFFSET ?`,
    ...params, opts.limit ?? 30, opts.offset ?? 0,
  );
  return { total, topics };
}

export function getTopic(ctx: Ctx, viewer: User | null, id: number): Topic {
  const t = ctx.db.get<Topic>(`SELECT * FROM topics t WHERE t.id = ? AND ${visibleTopic(ctx, viewer)}`, id);
  if (!t && !viewer && ctx.db.get("SELECT 1 FROM topics WHERE id = ? AND status = 'visible'", id)) throw new ForumError("unauthorized", "login_required");
  if (!t) throw new ForumError("not_found", "topic_not_found");
  return t;
}

export type PostRow = Post & {
  author_title: string | null;
  author_role: string | null;
  author_staff: number | null;
  author_posts: number | null;
  author_since: number | null;
  author_status: string | null;
  author_avatar: string | null;
  author_trusted: number | null;
  author_signature: string | null;
};

const POST_SELECT = `SELECT p.*, u.title AS author_title, u.role AS author_role, u.is_staff AS author_staff,
       u.num_posts AS author_posts, u.created_at AS author_since, u.status AS author_status,
       u.avatar AS author_avatar, u.trusted AS author_trusted, u.signature_html AS author_signature
  FROM posts p LEFT JOIN users u ON u.id = p.user_id`;

export function listPosts(ctx: Ctx, viewer: User | null, topicId: number, page: number, perPage: number) {
  getTopic(ctx, viewer, topicId);
  const total = ctx.db.value<number>(`SELECT COUNT(*) FROM posts p WHERE p.topic_id = ? AND ${visiblePost(ctx, viewer)}`, topicId) ?? 0;
  const posts = ctx.db.all<PostRow>(
    `${POST_SELECT} WHERE p.topic_id = ? AND ${visiblePost(ctx, viewer)} ORDER BY p.id LIMIT ? OFFSET ?`,
    topicId, perPage, (page - 1) * perPage,
  );
  return { total, posts };
}

export function getPost(ctx: Ctx, viewer: User | null, id: number): PostRow {
  const p = ctx.db.get<PostRow>(`${POST_SELECT} WHERE p.id = ? AND ${visiblePost(ctx, viewer)}`, id);
  if (!p) throw new ForumError("not_found", "post_not_found");
  getTopic(ctx, viewer, p.topic_id);
  return p;
}

/** Topic and page number where a post appears, for /post/:id links. */
export function locatePost(ctx: Ctx, viewer: User | null, postId: number, perPage: number): { topic: Topic; page: number } {
  const p = getPost(ctx, viewer, postId);
  const topic = getTopic(ctx, viewer, p.topic_id);
  const before = ctx.db.value<number>(`SELECT COUNT(*) FROM posts p WHERE p.topic_id = ? AND p.id < ? AND ${visiblePost(ctx, viewer)}`, p.topic_id, postId) ?? 0;
  return { topic, page: Math.floor(before / perPage) + 1 };
}

export function markRead(ctx: Ctx, userId: number, topicId: number, lastPostId: number | null): void {
  if (!lastPostId) return;
  ctx.db.run(
    `INSERT INTO topic_reads (user_id, topic_id, last_post_id) VALUES (?, ?, ?)
     ON CONFLICT(user_id, topic_id) DO UPDATE SET last_post_id = MAX(last_post_id, excluded.last_post_id)`,
    userId, topicId, lastPostId,
  );
}

export function countView(ctx: Ctx, topicId: number): void {
  ctx.db.run("UPDATE topics SET num_views = num_views + 1 WHERE id = ?", topicId);
}

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

function requireActive(actor: User | null): asserts actor is User {
  if (!actor) throw new ForumError("unauthorized", "login_required");
  if (actor.status === "banned") throw new ForumError("forbidden", "account_banned");
  if (actor.status !== "active") throw new ForumError("forbidden", "account_inactive");
}

export function canStartTopic(ctx: Ctx, forum: Forum, actor: User | null): boolean {
  return !!actor && actor.status === "active" && (!forum.locked || canModerate(ctx, actor, forum.id));
}

export function canReply(ctx: Ctx, topic: Topic, forum: Forum, actor: User | null): boolean {
  return !!actor && actor.status === "active" && topic.status !== "deleted" && ((!topic.closed && !forum.locked) || canModerate(ctx, actor, forum.id));
}

export function canEdit(ctx: Ctx, post: Post, topic: Topic, actor: User | null): boolean {
  if (!actor || actor.status !== "active") return false;
  if (canModerate(ctx, actor, topic.forum_id)) return true;
  if (post.user_id !== actor.id || topic.closed) return false;
  const windowMin = ctx.settings.int("posts.edit_window_minutes");
  return windowMin === 0 || now() - post.created_at < windowMin * 60;
}

export function canDelete(ctx: Ctx, post: Post, topic: Topic, actor: User | null): boolean {
  if (!actor || actor.status !== "active") return false;
  if (canModerate(ctx, actor, topic.forum_id)) return true;
  if (post.user_id !== actor.id) return false;
  // authors can delete their own replies, and their topic only while nobody answered
  return post.id !== topic.first_post_id || topic.num_replies === 0;
}

export function canMarkSolved(ctx: Ctx, topic: Topic, actor: User | null): boolean {
  return !!actor && actor.status === "active" && (topic.user_id === actor.id || canModerate(ctx, actor, topic.forum_id));
}

function requireModerator(ctx: Ctx, actor: User | null, forumId: number): asserts actor is User {
  if (!canModerate(ctx, actor, forumId)) throw new ForumError("forbidden", "forbidden");
}

function floodCheck(ctx: Ctx, actor: User, via: Via): void {
  if (isMod(actor) || via !== "web") return;
  const wait = ctx.settings.int("flood.seconds");
  if (wait > 0 && actor.last_post_at && now() - actor.last_post_at < wait) {
    throw new ForumError("rate_limited", "flood");
  }
}

function needsApproval(ctx: Ctx, actor: User): boolean {
  if (isMod(actor) || actor.trusted) return false;
  return ctx.settings.int("moderation.premoderate_posts") > 0;
}

/**
 * Spam filter for members who are not trusted yet (lib/spam.ts heuristics: links,
 * spam phrases, SEO anchors, cheap domains). A post that scores at least
 * spam.hold_score waits for a moderator — listed apart, without an e-mail —
 * and its author sees the usual "awaiting approval". Returns the reasons, or null.
 */
export function spamVerdict(ctx: Ctx, actor: User, subject: string | null, body: string): string[] | null {
  if (isMod(actor) || actor.trusted) return null;
  const limit = ctx.settings.int("spam.hold_score");
  if (limit <= 0) return null;
  const allow = ctx.settings.get("spam.allow_domains").split(/[\s,]+/).filter(Boolean);
  const { score, reasons } = scorePost(
    { body, subject, authorPosts: actor.num_posts, authorRole: actor.role },
    { allowDomains: [new URL(ctx.config.publicUrl).hostname, ...allow] },
  );
  return score >= limit ? [`score ${score}`, ...reasons] : null;
}

function cleanSubject(subject: string): string {
  const s = subject.replace(/\s+/g, " ").trim();
  if (s.length < LIMITS.subjectMin) throw new ForumError("invalid", "subject_short");
  if (s.length > LIMITS.subjectMax) throw new ForumError("invalid", "subject_long");
  return s;
}

function cleanBody(body: string): string {
  const b = body.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
  if (!b.trim()) throw new ForumError("invalid", "body_empty");
  if (b.length > LIMITS.bodyMax) throw new ForumError("invalid", "body_long");
  return b;
}

// ---------------------------------------------------------------------------
// Counters and search index
// ---------------------------------------------------------------------------

export function refreshTopic(ctx: Ctx, topicId: number): void {
  const agg = ctx.db.get<{ n: number; first: number | null; last: number | null }>(
    "SELECT COUNT(*) AS n, MIN(id) AS first, MAX(id) AS last FROM posts WHERE topic_id = ? AND status = 'visible'", topicId,
  )!;
  // topic status itself is set explicitly by create/approve/delete/restore; here only counters
  const firstAny = ctx.db.value<number>("SELECT MIN(id) FROM posts WHERE topic_id = ? AND status IN ('visible', 'pending')", topicId);
  const last = agg.last ? ctx.db.get<{ created_at: number; author_name: string }>("SELECT created_at, author_name FROM posts WHERE id = ?", agg.last) : undefined;
  ctx.db.run(
    `UPDATE topics SET num_replies = ?, first_post_id = COALESCE(?, first_post_id), last_post_id = COALESCE(?, last_post_id),
            last_post_at = COALESCE(?, last_post_at), last_poster = COALESCE(?, last_poster)
      WHERE id = ?`,
    Math.max(0, agg.n - 1), firstAny ?? null, agg.last, last?.created_at ?? null, last?.author_name ?? null, topicId,
  );
  const solved = ctx.db.value<number>("SELECT solved_post_id FROM topics WHERE id = ?", topicId);
  if (solved && !ctx.db.get("SELECT 1 FROM posts WHERE id = ? AND status = 'visible'", solved)) {
    ctx.db.run("UPDATE topics SET solved_post_id = NULL WHERE id = ?", topicId);
  }
}

export function refreshForum(ctx: Ctx, forumId: number): void {
  const agg = ctx.db.get<{ topics: number; posts: number; last: number | null }>(
    `SELECT COUNT(DISTINCT t.id) AS topics, COUNT(p.id) AS posts, MAX(p.id) AS last
       FROM topics t LEFT JOIN posts p ON p.topic_id = t.id AND p.status = 'visible'
      WHERE t.forum_id = ? AND t.status = 'visible'`,
    forumId,
  )!;
  const lastAt = agg.last ? ctx.db.value<number>("SELECT created_at FROM posts WHERE id = ?", agg.last) : null;
  ctx.db.run("UPDATE forums SET num_topics = ?, num_posts = ?, last_post_id = ?, last_post_at = ? WHERE id = ?", agg.topics, agg.posts, agg.last, lastAt ?? null, forumId);
}

export function refreshUser(ctx: Ctx, userId: number): void {
  ctx.db.run(
    `UPDATE users SET num_posts = (SELECT COUNT(*) FROM posts WHERE user_id = ? AND status = 'visible'),
            last_post_at = (SELECT MAX(created_at) FROM posts WHERE user_id = ? AND status = 'visible')
      WHERE id = ?`,
    userId, userId, userId,
  );
}

export function indexPost(ctx: Ctx, postId: number): void {
  const p = ctx.db.get<{ id: number; body: string; status: string; topic_id: number }>("SELECT id, body, status, topic_id FROM posts WHERE id = ?", postId);
  ctx.db.run("DELETE FROM posts_fts WHERE rowid = ?", postId);
  if (!p || p.status !== "visible") return;
  const t = ctx.db.get<{ subject: string; first_post_id: number; status: string }>("SELECT subject, first_post_id, status FROM topics WHERE id = ?", p.topic_id);
  if (!t || t.status !== "visible") return;
  ctx.db.run("INSERT INTO posts_fts (rowid, subject, body) VALUES (?, ?, ?)", postId, t.first_post_id === postId ? t.subject : "", plainText(p.body));
}

function reindexTopic(ctx: Ctx, topicId: number): void {
  for (const r of ctx.db.all<{ id: number }>("SELECT id FROM posts WHERE topic_id = ?", topicId)) indexPost(ctx, r.id);
}

function afterChange(ctx: Ctx, topicId: number, forumIds: number[], userIds: (number | null)[]): void {
  refreshTopic(ctx, topicId);
  for (const f of new Set(forumIds)) refreshForum(ctx, f);
  for (const u of new Set(userIds)) if (u) refreshUser(ctx, u);
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

export interface NewTopic {
  forumId: number;
  subject: string;
  body: string;
  attachmentIds?: number[];
  ip?: string | null;
  poll?: PollInput | null;
}

export function createTopic(ctx: Ctx, actor: User | null, via: Via, input: NewTopic): { topic: Topic; post: Post } {
  requireActive(actor);
  const forum = getForum(ctx, actor, input.forumId);
  if (!canStartTopic(ctx, forum, actor)) throw new ForumError("forbidden", "forum_locked");
  floodCheck(ctx, actor, via);
  const subject = cleanSubject(input.subject);
  const body = cleanBody(input.body);
  const held = spamVerdict(ctx, actor, subject, body);
  const pending = held !== null || needsApproval(ctx, actor);
  const t = now();
  const result = ctx.db.tx(() => {
    const topicId = ctx.db.run(
      `INSERT INTO topics (forum_id, subject, slug, user_id, author_name, created_at, last_post_at, last_poster, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      forum.id, subject, slugify(subject), actor.id, actor.username, t, t, actor.username, pending ? "pending" : "visible",
    ).lastInsertRowid;
    const postId = insertPost(ctx, actor, via, topicId, body, pending, input.ip ?? null, t, held);
    attachToPost(ctx, actor, postId, input.attachmentIds ?? []);
    ctx.db.run("UPDATE topics SET first_post_id = ? WHERE id = ?", postId, topicId);
    if (input.poll) savePoll(ctx, topicId, input.poll);
    ctx.db.run("UPDATE users SET last_post_at = ? WHERE id = ?", t, actor.id);
    afterChange(ctx, topicId, [forum.id], [actor.id]);
    indexPost(ctx, postId);
    if (actor.notify_replies) subscribe(ctx, actor.id, topicId);
    if (via === "mcp") audit(ctx, actor, via, "topic.create", `topic:${topicId}`, { subject });
    return { topicId, postId };
  });
  const topic = ctx.db.get<Topic>("SELECT * FROM topics WHERE id = ?", result.topicId)!;
  const post = ctx.db.get<Post>("SELECT * FROM posts WHERE id = ?", result.postId)!;
  if (pending) { if (!held) notifyModerators(ctx, "pending", { topic, post }); }
  else notifyNewPost(ctx, topic, post, true);
  return { topic, post };
}

function insertPost(ctx: Ctx, actor: User, via: Via, topicId: number, body: string, pending: boolean, ip: string | null, t: number, held: string[] | null = null): number {
  return ctx.db.run(
    `INSERT INTO posts (topic_id, user_id, author_name, body, html, created_at, status, via, ip, spam_reasons)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    topicId, actor.id, actor.username, body, renderMarkdown(body), t, pending ? "pending" : "visible", via, ip, held ? JSON.stringify(held) : null,
  ).lastInsertRowid;
}

export interface NewReply {
  topicId: number;
  body: string;
  attachmentIds?: number[];
  ip?: string | null;
}

export function createReply(ctx: Ctx, actor: User | null, via: Via, input: NewReply): Post {
  requireActive(actor);
  const topic = getTopic(ctx, actor, input.topicId);
  const forum = forumById(ctx, topic.forum_id);
  if (!canReply(ctx, topic, forum, actor)) throw new ForumError("forbidden", topic.closed ? "topic_closed" : "forum_locked");
  floodCheck(ctx, actor, via);
  const body = cleanBody(input.body);
  const held = spamVerdict(ctx, actor, null, body);
  const pending = held !== null || needsApproval(ctx, actor) || topic.status === "pending";
  const t = now();
  const postId = ctx.db.tx(() => {
    const id = insertPost(ctx, actor, via, topic.id, body, pending, input.ip ?? null, t, held);
    attachToPost(ctx, actor, id, input.attachmentIds ?? []);
    ctx.db.run("UPDATE users SET last_post_at = ? WHERE id = ?", t, actor.id);
    afterChange(ctx, topic.id, [forum.id], [actor.id]);
    indexPost(ctx, id);
    if (actor.notify_replies) subscribe(ctx, actor.id, topic.id);
    markRead(ctx, actor.id, topic.id, id);
    if (via === "mcp") audit(ctx, actor, via, "post.create", `post:${id}`, { topic: topic.id });
    return id;
  });
  const post = ctx.db.get<Post>("SELECT * FROM posts WHERE id = ?", postId)!;
  const fresh = ctx.db.get<Topic>("SELECT * FROM topics WHERE id = ?", topic.id)!;
  if (pending) { if (!held) notifyModerators(ctx, "pending", { topic: fresh, post }); }
  else notifyNewPost(ctx, fresh, post, false);
  return post;
}

export function editPost(
  ctx: Ctx, actor: User | null, via: Via, postId: number,
  input: { body: string; subject?: string; attachmentIds?: number[]; poll?: PollInput | null },
): Post {
  requireActive(actor);
  const post = getPost(ctx, actor, postId);
  const topic = getTopic(ctx, actor, post.topic_id);
  if (!canEdit(ctx, post, topic, actor)) throw new ForumError("forbidden", "cannot_edit");
  const body = cleanBody(input.body);
  const subject = input.subject !== undefined && post.id === topic.first_post_id ? cleanSubject(input.subject) : undefined;
  // an untrusted member editing spam into a post that is already public: hide it until a moderator looks
  const held = post.user_id === actor.id && post.status === "visible" ? spamVerdict(ctx, actor, subject ?? null, body) : null;
  ctx.db.tx(() => {
    ctx.db.run(
      "UPDATE posts SET body = ?, html = ?, edited_at = ?, edited_by = ? WHERE id = ?",
      body, renderMarkdown(body), now(), actor.username, postId,
    );
    if (held) {
      ctx.db.run("UPDATE posts SET status = 'pending', spam_reasons = ? WHERE id = ?", JSON.stringify(held), postId);
      if (post.id === topic.first_post_id) ctx.db.run("UPDATE topics SET status = 'pending' WHERE id = ?", topic.id);
      afterChange(ctx, topic.id, [topic.forum_id], [actor.id]);
    }
    if (subject && subject !== topic.subject) {
      ctx.db.run("UPDATE topics SET subject = ?, slug = ? WHERE id = ?", subject, slugify(subject), topic.id);
    }
    attachToPost(ctx, actor, postId, input.attachmentIds ?? []);
    // a poll belongs to the first post: undefined leaves it alone, null removes it
    if (input.poll !== undefined && post.id === topic.first_post_id) savePoll(ctx, topic.id, input.poll);
    indexPost(ctx, postId);
    if (via === "mcp" || post.user_id !== actor.id) audit(ctx, actor, via, "post.edit", `post:${postId}`);
  });
  return ctx.db.get<Post>("SELECT * FROM posts WHERE id = ?", postId)!;
}

/** Soft delete. Deleting the first post removes the whole topic. */
export function deletePost(ctx: Ctx, actor: User | null, via: Via, postId: number, opts: { spam?: boolean; reason?: string } = {}): { topicDeleted: boolean } {
  requireActive(actor);
  const post = getPost(ctx, actor, postId);
  const topic = getTopic(ctx, actor, post.topic_id);
  if (!canDelete(ctx, post, topic, actor)) throw new ForumError("forbidden", "cannot_delete");
  const moderator = canModerate(ctx, actor, topic.forum_id);
  const status = opts.spam && moderator ? "spam" : "deleted";
  const topicDeleted = post.id === topic.first_post_id;
  ctx.db.tx(() => {
    if (topicDeleted) {
      const users = ctx.db.all<{ user_id: number | null }>("SELECT DISTINCT user_id FROM posts WHERE topic_id = ?", topic.id).map((r) => r.user_id);
      ctx.db.run(`UPDATE posts SET status = ? WHERE id = ?`, status, post.id);
      ctx.db.run(`UPDATE posts SET status = 'deleted' WHERE topic_id = ? AND id <> ? AND status IN ('visible', 'pending')`, topic.id, post.id);
      ctx.db.run("UPDATE topics SET status = 'deleted' WHERE id = ?", topic.id);
      reindexTopic(ctx, topic.id);
      refreshForum(ctx, topic.forum_id);
      for (const u of new Set(users)) if (u) refreshUser(ctx, u);
    } else {
      ctx.db.run("UPDATE posts SET status = ? WHERE id = ?", status, post.id);
      indexPost(ctx, post.id);
      afterChange(ctx, topic.id, [topic.forum_id], [post.user_id]);
    }
    ctx.db.run("UPDATE reports SET resolved_at = ?, resolved_by = ? WHERE post_id = ? AND resolved_at IS NULL", now(), actor.id, post.id);
    if (via === "mcp" || moderator) audit(ctx, actor, via, topicDeleted ? "topic.delete" : "post.delete", `post:${postId}`, { status, reason: opts.reason });
  });
  return { topicDeleted };
}

/** Moderator: brings back a deleted post or topic. */
export function restorePost(ctx: Ctx, actor: User | null, via: Via, postId: number): void {
  requireActive(actor);
  const post = ctx.db.get<Post>("SELECT * FROM posts WHERE id = ?", postId);
  if (!post) throw new ForumError("not_found", "post_not_found");
  const topic = ctx.db.get<Topic>("SELECT * FROM topics WHERE id = ?", post.topic_id)!;
  requireModerator(ctx, actor, topic.forum_id);
  ctx.db.tx(() => {
    if (topic.status === "deleted") {
      ctx.db.run("UPDATE topics SET status = 'visible' WHERE id = ?", topic.id);
      ctx.db.run("UPDATE posts SET status = 'visible' WHERE topic_id = ? AND status = 'deleted'", topic.id);
    }
    ctx.db.run("UPDATE posts SET status = 'visible' WHERE id = ?", postId);
    const users = ctx.db.all<{ user_id: number | null }>("SELECT DISTINCT user_id FROM posts WHERE topic_id = ?", topic.id).map((r) => r.user_id);
    afterChange(ctx, topic.id, [topic.forum_id], users);
    reindexTopic(ctx, topic.id);
    audit(ctx, actor, via, "post.restore", `post:${postId}`);
  });
}

export function approvePost(ctx: Ctx, actor: User | null, via: Via, postId: number): Post {
  requireActive(actor);
  const post = ctx.db.get<Post>("SELECT * FROM posts WHERE id = ? AND status = 'pending'", postId);
  if (!post) throw new ForumError("not_found", "post_not_found");
  const topicBefore = ctx.db.get<Topic>("SELECT * FROM topics WHERE id = ?", post.topic_id)!;
  requireModerator(ctx, actor, topicBefore.forum_id);
  const isFirst = topicBefore.first_post_id === post.id;
  ctx.db.tx(() => {
    ctx.db.run("UPDATE posts SET status = 'visible', spam_reasons = NULL WHERE id = ?", postId);
    if (isFirst) {
      ctx.db.run("UPDATE topics SET status = 'visible' WHERE id = ?", post.topic_id);
      // replies that waited only because the topic was pending
      ctx.db.run(
        `UPDATE posts SET status = 'visible' WHERE topic_id = ? AND status = 'pending'
           AND user_id IN (SELECT id FROM users WHERE trusted = 1 OR role IN ('admin', 'moderator'))`,
        post.topic_id,
      );
    }
    if (post.user_id) ctx.db.run("UPDATE users SET trusted = 1 WHERE id = ?", post.user_id);
    const users = ctx.db.all<{ user_id: number | null }>("SELECT DISTINCT user_id FROM posts WHERE topic_id = ?", post.topic_id).map((r) => r.user_id);
    afterChange(ctx, post.topic_id, [topicBefore.forum_id], users);
    reindexTopic(ctx, post.topic_id);
    audit(ctx, actor, via, "post.approve", `post:${postId}`);
  });
  const topic = ctx.db.get<Topic>("SELECT * FROM topics WHERE id = ?", post.topic_id)!;
  const fresh = ctx.db.get<Post>("SELECT * FROM posts WHERE id = ?", postId)!;
  notifyNewPost(ctx, topic, fresh, isFirst);
  return fresh;
}

/** Moderator: rejects a pending post; as spam it can also ban the author and remove all their posts. */
export function rejectPost(ctx: Ctx, actor: User | null, via: Via, postId: number, opts: { spam?: boolean; banAuthor?: boolean } = {}): void {
  requireActive(actor);
  const post = ctx.db.get<Post>("SELECT * FROM posts WHERE id = ?", postId);
  if (!post) throw new ForumError("not_found", "post_not_found");
  requireModerator(ctx, actor, ctx.db.value<number>("SELECT forum_id FROM topics WHERE id = ?", post.topic_id)!);
  // banning is for moderators of the whole board; a forum moderator rejects the post only
  const ban = opts.banAuthor && isMod(actor) && post.user_id;
  ctx.db.tx(() => {
    if (ban) {
      banUserAndPurge(ctx, actor, via, post.user_id!, opts.spam ? "spam" : "rejected");
    } else {
      const topic = ctx.db.get<Topic>("SELECT * FROM topics WHERE id = ?", post.topic_id)!;
      ctx.db.run("UPDATE posts SET status = ? WHERE id = ?", opts.spam ? "spam" : "deleted", postId);
      if (topic.first_post_id === postId) ctx.db.run("UPDATE topics SET status = 'deleted' WHERE id = ?", topic.id);
      indexPost(ctx, postId);
      afterChange(ctx, topic.id, [topic.forum_id], [post.user_id]);
      audit(ctx, actor, via, "post.reject", `post:${postId}`, { spam: !!opts.spam });
    }
  });
}

/** Bans a user and hides everything they posted (spam cleanup). */
export function banUserAndPurge(ctx: Ctx, actor: User, via: Via, userId: number, reason: string): { posts: number } {
  if (!isMod(actor)) throw new ForumError("forbidden", "forbidden");
  const target = ctx.db.get<User>("SELECT * FROM users WHERE id = ?", userId);
  if (!target) throw new ForumError("not_found", "user_not_found");
  if (target.role !== "member" && actor.role !== "admin") throw new ForumError("forbidden", "forbidden");
  if (target.id === actor.id) throw new ForumError("invalid", "cannot_demote_self");
  return ctx.db.tx(() => {
    const posts = ctx.db.all<{ id: number; topic_id: number }>("SELECT id, topic_id FROM posts WHERE user_id = ? AND status IN ('visible', 'pending')", userId);
    ctx.db.run("UPDATE posts SET status = 'spam' WHERE user_id = ? AND status IN ('visible', 'pending')", userId);
    const topics = new Set(posts.map((p) => p.topic_id));
    // topics they started disappear entirely
    for (const t of ctx.db.all<{ id: number }>("SELECT id FROM topics WHERE user_id = ? AND status <> 'deleted'", userId)) {
      ctx.db.run("UPDATE topics SET status = 'deleted' WHERE id = ?", t.id);
      topics.add(t.id);
    }
    const forums = new Set<number>();
    for (const tid of topics) {
      refreshTopic(ctx, tid);
      reindexTopic(ctx, tid);
      forums.add(ctx.db.value<number>("SELECT forum_id FROM topics WHERE id = ?", tid)!);
    }
    for (const f of forums) refreshForum(ctx, f);
    ctx.db.run("UPDATE users SET status = 'banned', trusted = 0, mcp_scopes = '' WHERE id = ?", userId);
    ctx.db.run("DELETE FROM sessions WHERE user_id = ?", userId);
    if (target.email) ctx.db.run("INSERT INTO bans (kind, value, reason, created_at, created_by) VALUES ('email', ?, ?, ?, ?)", target.email, reason, now(), actor.id);
    refreshUser(ctx, userId);
    audit(ctx, actor, via, "user.ban_purge", `user:${userId}`, { reason, posts: posts.length });
    return { posts: posts.length };
  });
}

/**
 * Moderator changes to a topic; its author may only rename it. `sticky` is
 * 0/false, 1/true (pinned in its forum) or 2 (announcement in every forum,
 * board moderators only). Moving needs moderator rights in both forums.
 */
export function updateTopic(
  ctx: Ctx, actor: User | null, via: Via, topicId: number,
  u: { closed?: boolean; sticky?: boolean | 0 | 1 | 2; forumId?: number; subject?: string },
): Topic {
  requireActive(actor);
  const topic = getTopic(ctx, actor, topicId);
  const own = topic.user_id === actor.id;
  if (!canModerate(ctx, actor, topic.forum_id) && !(own && u.subject !== undefined && u.closed === undefined && u.sticky === undefined && u.forumId === undefined)) {
    throw new ForumError("forbidden", "forbidden");
  }
  const sticky = u.sticky === undefined ? undefined : Number(u.sticky);
  if (sticky !== undefined && ![0, 1, 2].includes(sticky)) throw new ForumError("invalid", "invalid");
  if ((sticky === 2 || (sticky !== undefined && topic.sticky === 2)) && !isMod(actor)) throw new ForumError("forbidden", "forbidden");
  if (u.forumId !== undefined && u.forumId !== topic.forum_id) {
    getForum(ctx, actor, u.forumId);
    requireModerator(ctx, actor, u.forumId);
  }
  ctx.db.tx(() => {
    if (u.closed !== undefined) ctx.db.run("UPDATE topics SET closed = ? WHERE id = ?", u.closed ? 1 : 0, topicId);
    if (sticky !== undefined) ctx.db.run("UPDATE topics SET sticky = ? WHERE id = ?", sticky, topicId);
    if (u.subject !== undefined) {
      const s = cleanSubject(u.subject);
      ctx.db.run("UPDATE topics SET subject = ?, slug = ? WHERE id = ?", s, slugify(s), topicId);
      if (topic.first_post_id) indexPost(ctx, topic.first_post_id);
    }
    if (u.forumId !== undefined && u.forumId !== topic.forum_id) {
      ctx.db.run("UPDATE topics SET forum_id = ? WHERE id = ?", u.forumId, topicId);
      refreshForum(ctx, topic.forum_id);
      refreshForum(ctx, u.forumId);
    }
    if (via === "mcp" || canModerate(ctx, actor, topic.forum_id)) audit(ctx, actor, via, "topic.update", `topic:${topicId}`, u);
  });
  return ctx.db.get<Topic>("SELECT * FROM topics WHERE id = ?", topicId)!;
}

export function markSolved(ctx: Ctx, actor: User | null, via: Via, topicId: number, postId: number | null): Topic {
  requireActive(actor);
  const topic = getTopic(ctx, actor, topicId);
  if (!canMarkSolved(ctx, topic, actor)) throw new ForumError("forbidden", "forbidden");
  if (postId !== null) {
    const p = ctx.db.get<Post>("SELECT * FROM posts WHERE id = ? AND topic_id = ? AND status = 'visible'", postId, topicId);
    if (!p) throw new ForumError("not_found", "post_not_found");
    if (p.id === topic.first_post_id) throw new ForumError("invalid", "solution_is_question");
  }
  ctx.db.run("UPDATE topics SET solved_post_id = ? WHERE id = ?", postId, topicId);
  if (via === "mcp") audit(ctx, actor, via, "topic.solved", `topic:${topicId}`, { post: postId });
  return ctx.db.get<Topic>("SELECT * FROM topics WHERE id = ?", topicId)!;
}

// ---------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------

export function subscribe(ctx: Ctx, userId: number, topicId: number): void {
  ctx.db.run("INSERT OR IGNORE INTO subscriptions (user_id, topic_id) VALUES (?, ?)", userId, topicId);
}
export function unsubscribe(ctx: Ctx, userId: number, topicId: number): void {
  ctx.db.run("DELETE FROM subscriptions WHERE user_id = ? AND topic_id = ?", userId, topicId);
}
export function isSubscribed(ctx: Ctx, userId: number, topicId: number): boolean {
  return !!ctx.db.get("SELECT 1 FROM subscriptions WHERE user_id = ? AND topic_id = ?", userId, topicId);
}
export function subscribeForum(ctx: Ctx, userId: number, forumId: number, on: boolean): void {
  if (on) ctx.db.run("INSERT OR IGNORE INTO forum_subscriptions (user_id, forum_id) VALUES (?, ?)", userId, forumId);
  else ctx.db.run("DELETE FROM forum_subscriptions WHERE user_id = ? AND forum_id = ?", userId, forumId);
}
export function isForumSubscribed(ctx: Ctx, userId: number, forumId: number): boolean {
  return !!ctx.db.get("SELECT 1 FROM forum_subscriptions WHERE user_id = ? AND forum_id = ?", userId, forumId);
}

// ---------------------------------------------------------------------------
// Moderation queue, reports, search, activity
// ---------------------------------------------------------------------------

/** SQL condition on a topic's forum: where the actor moderates. Throws when they moderate nothing. */
function moderatedSql(ctx: Ctx, actor: User | null, column: string): string {
  if (isMod(actor)) return "1";
  const ids = [...moderatedForumIds(ctx, actor)];
  if (!ids.length) throw new ForumError("forbidden", "forbidden");
  return `${column} IN (${ids.join(",")})`;
}

export function moderationQueue(ctx: Ctx, actor: User | null) {
  const where = moderatedSql(ctx, actor, "t.forum_id");
  return ctx.db.all<PostRow & { subject: string; topic_slug: string; is_first: number; forum_id: number }>(
    `${POST_SELECT.replace("FROM posts p", ", t.subject, t.slug AS topic_slug, t.forum_id, (t.first_post_id = p.id) AS is_first FROM posts p JOIN topics t ON t.id = p.topic_id")}
      WHERE p.status = 'pending' AND ${where} ORDER BY p.id`,
  );
}

export function reportPost(ctx: Ctx, actor: User | null, postId: number, reason: string): void {
  requireActive(actor);
  const post = getPost(ctx, actor, postId);
  const r = reason.trim().slice(0, 1000);
  if (!r) throw new ForumError("invalid", "reason_empty");
  if (ctx.db.get("SELECT 1 FROM reports WHERE post_id = ? AND user_id = ? AND resolved_at IS NULL", postId, actor.id)) return;
  ctx.db.run("INSERT INTO reports (post_id, user_id, reason, created_at) VALUES (?, ?, ?, ?)", postId, actor.id, r, now());
  const topic = ctx.db.get<Topic>("SELECT * FROM topics WHERE id = ?", post.topic_id)!;
  notifyModerators(ctx, "report", { topic, post, reason: r, reporter: actor.username });
}

export function listReports(ctx: Ctx, actor: User | null, open = true) {
  const where = moderatedSql(ctx, actor, "t.forum_id");
  return ctx.db.all(
    `SELECT r.*, u.username AS reporter, p.author_name, p.body, p.topic_id, t.subject, t.slug AS topic_slug, p.status AS post_status
       FROM reports r LEFT JOIN users u ON u.id = r.user_id JOIN posts p ON p.id = r.post_id JOIN topics t ON t.id = p.topic_id
      WHERE ${open ? "r.resolved_at IS NULL" : "1"} AND ${where} ORDER BY r.id DESC LIMIT 200`,
  );
}

export function resolveReport(ctx: Ctx, actor: User | null, via: Via, reportId: number): void {
  const forumId = ctx.db.value<number>(
    "SELECT t.forum_id FROM reports r JOIN posts p ON p.id = r.post_id JOIN topics t ON t.id = p.topic_id WHERE r.id = ?", reportId,
  );
  if (forumId === undefined) throw new ForumError("not_found", "not_found");
  requireModerator(ctx, actor, forumId);
  ctx.db.run("UPDATE reports SET resolved_at = ?, resolved_by = ? WHERE id = ?", now(), actor.id, reportId);
  audit(ctx, actor, via, "report.resolve", `report:${reportId}`);
}

/** Builds a safe FTS5 query: every word becomes a quoted prefix term, all required. */
export function ftsQuery(q: string): string | null {
  const words = q.normalize("NFC").match(/[\p{L}\p{N}][\p{L}\p{N}._-]*/gu) ?? [];
  const terms = words.slice(0, 12).map((w) => `"${w.replace(/"/g, "")}"*`);
  return terms.length ? terms.join(" AND ") : null;
}

export interface SearchHit {
  post_id: number;
  topic_id: number;
  subject: string;
  slug: string;
  forum_id: number;
  author_name: string;
  created_at: number;
  snippet: string;
  is_first: number;
}

export function search(ctx: Ctx, viewer: User | null, q: string, opts: { forumId?: number; author?: string; limit?: number; offset?: number; topicsOnly?: boolean } = {}) {
  const fts = ftsQuery(q);
  if (!fts) return { total: 0, hits: [] as SearchHit[] };
  const where = ["posts_fts MATCH ?", "p.status = 'visible'", "t.status = 'visible'", readableForumSql(ctx, viewer, "t.forum_id")];
  const params: any[] = [fts];
  if (opts.forumId) { where.push("t.forum_id = ?"); params.push(opts.forumId); }
  if (opts.author) { where.push("p.author_name = ? COLLATE NOCASE"); params.push(opts.author); }
  if (opts.topicsOnly) where.push("p.id = t.first_post_id");
  const w = where.join(" AND ");
  const from = "FROM posts_fts JOIN posts p ON p.id = posts_fts.rowid JOIN topics t ON t.id = p.topic_id";
  const total = ctx.db.value<number>(`SELECT COUNT(*) ${from} WHERE ${w}`, ...params) ?? 0;
  const hits = ctx.db.all<SearchHit>(
    `SELECT p.id AS post_id, t.id AS topic_id, t.subject, t.slug, t.forum_id, p.author_name, p.created_at,
            snippet(posts_fts, 1, '\u0002', '\u0003', '…', 24) AS snippet, (p.id = t.first_post_id) AS is_first
       ${from} WHERE ${w} ORDER BY bm25(posts_fts, 4.0, 1.0) LIMIT ? OFFSET ?`,
    ...params, opts.limit ?? 25, opts.offset ?? 0,
  );
  return { total, hits };
}

/** New topics, replies and members since a timestamp — the "what's new" feed. */
export function whatsNew(ctx: Ctx, viewer: User | null, since: number, limit = 50) {
  const posts = ctx.db.all<PostRow & { subject: string; topic_slug: string; is_first: number; forum_id: number }>(
    `${POST_SELECT.replace("FROM posts p", ", t.subject, t.slug AS topic_slug, t.forum_id, (t.first_post_id = p.id) AS is_first FROM posts p JOIN topics t ON t.id = p.topic_id")}
      WHERE p.created_at > ? AND ${visiblePost(ctx, viewer)} AND ${visibleTopic(ctx, viewer)}
      ORDER BY p.created_at, p.id LIMIT ?`,
    since, limit + 1,
  );
  const more = posts.length > limit;
  if (more) posts.pop();
  const members = isMod(viewer)
    ? ctx.db.all<{ id: number; username: string; created_at: number; status: string }>(
        "SELECT id, username, created_at, status FROM users WHERE created_at > ? ORDER BY created_at LIMIT 100", since,
      )
    : [];
  const pending = isMod(viewer) ? ctx.db.value<number>("SELECT COUNT(*) FROM posts WHERE status = 'pending'") ?? 0 : 0;
  const openReports = isMod(viewer) ? ctx.db.value<number>("SELECT COUNT(*) FROM reports WHERE resolved_at IS NULL") ?? 0 : 0;
  // (forum moderators see their queue through moderation_queue)
  const cursor = posts.length ? posts[posts.length - 1].created_at : since;
  return { posts, members, pending, openReports, more, cursor };
}

/** Members with the most visible posts in the last `days` days — the "most helpful" list. */
export function topPosters(ctx: Ctx, days = 365, limit = 6) {
  return ctx.db.all<{ user_id: number; username: string; n: number; is_staff: number; avatar: string | null }>(
    `SELECT u.id AS user_id, u.username, u.is_staff, u.avatar, COUNT(*) AS n FROM posts p JOIN users u ON u.id = p.user_id
      WHERE p.status = 'visible' AND p.created_at > ? AND u.status = 'active'
      GROUP BY u.id ORDER BY n DESC LIMIT ?`,
    Math.floor(Date.now() / 1000) - days * 86400, limit,
  );
}

export function stats(ctx: Ctx, viewer: User | null = null) {
  const read = readableForumSql(ctx, viewer, "t.forum_id");
  return {
    topics: ctx.db.value<number>(`SELECT COUNT(*) FROM topics t WHERE t.status = 'visible' AND ${read}`) ?? 0,
    posts: ctx.db.value<number>(`SELECT COUNT(*) FROM posts p JOIN topics t ON t.id = p.topic_id WHERE p.status = 'visible' AND ${read}`) ?? 0,
    members: ctx.db.value<number>("SELECT COUNT(*) FROM users WHERE status = 'active'") ?? 0,
    newest: ctx.db.get<{ id: number; username: string }>("SELECT id, username FROM users WHERE status = 'active' ORDER BY id DESC LIMIT 1"),
  };
}

export function userPosts(ctx: Ctx, viewer: User | null, userId: number, limit = 20, offset = 0) {
  return ctx.db.all<PostRow & { subject: string; topic_slug: string }>(
    `${POST_SELECT.replace("FROM posts p", ", t.subject, t.slug AS topic_slug FROM posts p JOIN topics t ON t.id = p.topic_id")}
      WHERE p.user_id = ? AND ${visiblePost(ctx, viewer)} AND ${visibleTopic(ctx, viewer)} ORDER BY p.id DESC LIMIT ? OFFSET ?`,
    userId, limit, offset,
  );
}

// ---------------------------------------------------------------------------
// Admin: categories and forums
// ---------------------------------------------------------------------------

export function saveCategory(ctx: Ctx, actor: User, data: { id?: number; name: string; position?: number; i18n?: Texts }): number {
  if (actor.role !== "admin") throw new ForumError("forbidden", "forbidden");
  const name = data.name.trim();
  if (!name) throw new ForumError("invalid", "name_empty");
  const i18n = JSON.stringify(cleanTexts(data.i18n ?? {}));
  if (data.id) {
    ctx.db.run("UPDATE categories SET name = ?, position = ?, i18n = ? WHERE id = ?", name, data.position ?? 0, i18n, data.id);
    return data.id;
  }
  return ctx.db.run("INSERT INTO categories (name, position, i18n) VALUES (?, ?, ?)", name, data.position ?? 0, i18n).lastInsertRowid;
}

export interface ForumInput {
  id?: number;
  categoryId: number | null;
  /** a subforum takes its parent's category */
  parentId?: number | null;
  name: string;
  description: string;
  position?: number;
  locked?: boolean;
  i18n?: Texts;
  access?: ForumAccess;
  /** groups that read a forum with access "groups" (undefined: unchanged) */
  groupIds?: number[];
  /** members who moderate this forum (undefined: unchanged) */
  moderatorIds?: number[];
}

export function saveForum(ctx: Ctx, actor: User, data: ForumInput): number {
  if (!isAdmin(actor)) throw new ForumError("forbidden", "forbidden");
  const name = data.name.trim();
  if (!name) throw new ForumError("invalid", "name_empty");
  const i18n = JSON.stringify(cleanTexts(data.i18n ?? {}));
  const access: ForumAccess = data.access && ["public", "members", "groups"].includes(data.access) ? data.access : "public";
  let parentId = data.parentId ?? null;
  let categoryId = data.categoryId;
  if (parentId) {
    const parent = forumById(ctx, parentId);
    // no forum may end up inside itself
    for (let cur: Forum | undefined = parent, n = 0; cur && n < 100; cur = cur.parent_id ? ctx.db.get<Forum>("SELECT * FROM forums WHERE id = ?", cur.parent_id) : undefined, n++) {
      if (data.id && cur.id === data.id) throw new ForumError("invalid", "forum_parent_loop");
    }
    categoryId = parent.category_id;
  } else parentId = null;
  return ctx.db.tx(() => {
    let id: number;
    if (data.id) {
      ctx.db.run(
        "UPDATE forums SET category_id = ?, parent_id = ?, name = ?, slug = ?, description = ?, position = ?, locked = ?, i18n = ?, access = ? WHERE id = ?",
        categoryId, parentId, name, slugify(name), data.description.trim(), data.position ?? 0, data.locked ? 1 : 0, i18n, access, data.id,
      );
      id = data.id;
      // subforums follow their parent into its category
      const moveDown = (pid: number, seen = new Set<number>()) => {
        for (const k of ctx.db.all<{ id: number }>("SELECT id FROM forums WHERE parent_id = ?", pid)) {
          if (seen.has(k.id)) continue;
          seen.add(k.id);
          ctx.db.run("UPDATE forums SET category_id = ? WHERE id = ?", categoryId, k.id);
          moveDown(k.id, seen);
        }
      };
      moveDown(id);
      audit(ctx, actor, "web", "forum.update", `forum:${id}`);
    } else {
      id = ctx.db.run(
        "INSERT INTO forums (category_id, parent_id, name, slug, description, position, locked, i18n, access) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        categoryId, parentId, name, slugify(name), data.description.trim(), data.position ?? 0, data.locked ? 1 : 0, i18n, access,
      ).lastInsertRowid;
      audit(ctx, actor, "web", "forum.create", `forum:${id}`);
    }
    if (data.groupIds) {
      ctx.db.run("DELETE FROM forum_groups WHERE forum_id = ?", id);
      for (const g of new Set(data.groupIds)) ctx.db.run("INSERT OR IGNORE INTO forum_groups (forum_id, group_id) SELECT ?, id FROM groups WHERE id = ?", id, g);
    }
    if (data.moderatorIds) {
      ctx.db.run("DELETE FROM forum_moderators WHERE forum_id = ?", id);
      for (const u of new Set(data.moderatorIds)) ctx.db.run("INSERT OR IGNORE INTO forum_moderators (forum_id, user_id) SELECT ?, id FROM users WHERE id = ?", id, u);
    }
    return id;
  });
}

/** Deletes an empty forum; its subforums move up to its parent. */
export function deleteForum(ctx: Ctx, actor: User, id: number): void {
  if (!isAdmin(actor)) throw new ForumError("forbidden", "forbidden");
  const f = forumById(ctx, id);
  if (ctx.db.value<number>("SELECT COUNT(*) FROM topics WHERE forum_id = ?", id)) throw new ForumError("conflict", "forum_not_empty");
  ctx.db.tx(() => {
    ctx.db.run("UPDATE forums SET parent_id = ? WHERE parent_id = ?", f.parent_id, id);
    ctx.db.run("DELETE FROM forum_subscriptions WHERE forum_id = ?", id);
    ctx.db.run("DELETE FROM forums WHERE id = ?", id);
    audit(ctx, actor, "web", "forum.delete", `forum:${id}`, { name: f.name });
  });
}

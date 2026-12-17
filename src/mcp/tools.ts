/**
 * MCP tools. Each one runs a forum operation as the authorizing user with
 * via = "mcp", so permissions, the audit log and email notifications are
 * handled by the service layer exactly as for the web UI.
 */
import {
  approvePost, banUserAndPurge, createReply, createTopic, deletePost, editPost, getForum, getPost, getTopic,
  listCategories, listPosts, listReports, listTopics, locatePost, markSolved, moderationQueue, recentTopics,
  rejectPost, resolveReport, restorePost, search, stats, updateTopic, userPosts, whatsNew,
  type ForumListRow, type PostRow, type TopicRow,
} from "../forum/content.js";
import { attachmentsFor } from "../forum/attachments.js";
import { getPoll, vote, type Poll } from "../forum/polls.js";
import { getUser, getUserByName, type McpScope } from "../forum/users.js";
import { forumPath, postPath, topicPath, userPath } from "../forum/urls.js";
import { ForumError, isMod, type Ctx, type Post, type Topic } from "../forum/types.js";
import { excerpt } from "../lib/markdown.js";
import type { Principal } from "./oauth.js";

type Json = Record<string, any>;

export class ArgError extends Error {}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  scope: McpScope;
  input: Json;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  run: (ctx: Ctx, p: Principal, args: Json) => Json | Promise<Json>;
}

// ---------------------------------------------------------------------------
// Argument helpers
// ---------------------------------------------------------------------------
function int(a: Json, k: string, o: { required?: boolean; min?: number; max?: number; dflt?: number } = {}): number | undefined {
  const v = a[k];
  if (v === undefined || v === null || v === "") {
    if (o.required) throw new ArgError(`${k} is required`);
    return o.dflt;
  }
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isInteger(n)) throw new ArgError(`${k} must be an integer`);
  if (o.min !== undefined && n < o.min) throw new ArgError(`${k} must be ≥ ${o.min}`);
  if (o.max !== undefined && n > o.max) return o.max;
  return n;
}
const reqInt = (a: Json, k: string, min = 1) => int(a, k, { required: true, min })!;

function str(a: Json, k: string, o: { required?: boolean; max?: number } = {}): string | undefined {
  const v = a[k];
  if (v === undefined || v === null) {
    if (o.required) throw new ArgError(`${k} is required`);
    return undefined;
  }
  if (typeof v !== "string") throw new ArgError(`${k} must be a string`);
  if (o.required && !v.trim()) throw new ArgError(`${k} must not be empty`);
  if (o.max && v.length > o.max) throw new ArgError(`${k} is too long (max ${o.max})`);
  return v;
}

function bool(a: Json, k: string): boolean | undefined {
  const v = a[k];
  if (v === undefined || v === null) return undefined;
  if (typeof v === "boolean") return v;
  if (v === "true" || v === 1) return true;
  if (v === "false" || v === 0) return false;
  throw new ArgError(`${k} must be a boolean`);
}

const iso = (ts: number | null | undefined) => (ts ? new Date(ts * 1000).toISOString() : null);

/** ISO date/time, unix seconds or milliseconds, or a cursor "seconds:postId". */
export function parseSince(v: unknown, dfltDays = 7): { ts: number; afterId: number } {
  if (v === undefined || v === null || v === "") return { ts: Math.floor(Date.now() / 1000) - dfltDays * 86400, afterId: 0 };
  if (typeof v === "number") return { ts: Math.floor(v > 1e12 ? v / 1000 : v), afterId: 0 };
  const s = String(v).trim();
  const cur = s.match(/^(\d{9,11}):(\d+)$/);
  if (cur) return { ts: Number(cur[1]), afterId: Number(cur[2]) };
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return { ts: Math.floor(n > 1e12 ? n / 1000 : n), afterId: 0 };
  }
  const d = Date.parse(s);
  if (Number.isNaN(d)) throw new ArgError("since must be an ISO date, unix seconds or a cursor from a previous whats_new call");
  return { ts: Math.floor(d / 1000), afterId: 0 };
}

// ---------------------------------------------------------------------------
// Output shapes
// ---------------------------------------------------------------------------
const abs = (ctx: Ctx, path: string) => `${ctx.config.publicUrl.replace(/\/+$/, "")}${path}`;

function topicOut(ctx: Ctx, t: Topic | TopicRow): Json {
  return {
    id: t.id,
    subject: t.subject,
    forum_id: t.forum_id,
    ...("forum_name" in t && t.forum_name ? { forum: t.forum_name } : {}),
    author: t.author_name,
    author_id: t.user_id,
    created_at: iso(t.created_at),
    last_post_at: iso(t.last_post_at),
    last_poster: t.last_poster,
    replies: t.num_replies,
    views: t.num_views,
    closed: !!t.closed,
    pinned: !!t.sticky,
    ...(t.sticky === 2 ? { announcement: true } : {}),
    solved_post_id: t.solved_post_id,
    ...(t.status !== "visible" ? { status: t.status } : {}),
    url: abs(ctx, topicPath(t)),
  };
}

function postOut(ctx: Ctx, p: Post | PostRow, full: boolean): Json {
  const row = p as PostRow;
  return {
    id: p.id,
    topic_id: p.topic_id,
    author: p.author_name,
    author_id: p.user_id,
    ...(row.author_role && row.author_role !== "member" ? { author_role: row.author_role } : {}),
    ...(row.author_staff ? { author_staff: true } : {}),
    ...(row.author_title ? { author_title: row.author_title } : {}),
    created_at: iso(p.created_at),
    ...(p.edited_at ? { edited_at: iso(p.edited_at), edited_by: p.edited_by } : {}),
    ...(p.status !== "visible" ? { status: p.status } : {}),
    ...(p.via === "mcp" ? { via: "mcp" } : {}),
    ...(full ? { body: p.body } : { excerpt: excerpt(p.body, 300) }),
    url: abs(ctx, postPath(p.id)),
  };
}

function attachmentsOut(ctx: Ctx, postIds: number[]): Map<number, Json[]> {
  const out = new Map<number, Json[]>();
  for (const [postId, list] of attachmentsFor(ctx, postIds)) {
    out.set(postId, list.map((a) => ({
      id: a.id, filename: a.filename, mime: a.mime, size: a.size, image: !!a.is_image,
      url: abs(ctx, `/attachments/${a.id}/${encodeURIComponent(a.filename)}`),
    })));
  }
  return out;
}

function pollOut(poll: Poll): Json {
  return {
    question: poll.question,
    max_choices: poll.max_choices,
    ends_at: iso(poll.ends_at),
    closed: poll.closed,
    can_change_vote: !!poll.allow_change,
    total_votes: poll.total,
    options: poll.options.map((o) => ({ id: o.id, text: o.text, votes: o.votes, ...(poll.mine.includes(o.id) ? { my_vote: true } : {}) })),
  };
}

function forumOut(ctx: Ctx, f: ForumListRow): Json {
  return {
    id: f.id, name: f.name, description: f.description, moderators_only: !!f.locked,
    ...(f.access !== "public" ? { access: f.access } : {}),
    topics: f.num_topics, posts: f.num_posts, last_post_at: iso(f.last_post_at),
    last_topic: f.last_topic_id ? { id: f.last_topic_id, subject: f.last_topic_subject, url: abs(ctx, topicPath({ id: f.last_topic_id, slug: f.last_topic_slug ?? "" })) } : null,
    url: abs(ctx, forumPath(f)),
    ...(f.children.length ? { subforums: f.children.map((k) => forumOut(ctx, k)) } : {}),
  };
}

const perPage = (ctx: Ctx) => Math.max(1, ctx.settings.int("posts.per_page"));
const topicsPerPage = (ctx: Ctx) => Math.max(1, ctx.settings.int("topics.per_page"));

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const obj = (properties: Json, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const ID = (d: string) => ({ type: "integer", minimum: 1, description: d });

export const TOOLS: ToolDef[] = [
  // ---- forum.read -------------------------------------------------------
  {
    name: "whoami",
    title: "Who am I",
    description: "Returns the forum account this connection acts as, its role and the MCP permissions in effect. Call it once at the start if you need to know whether you can write or moderate.",
    scope: "forum.read",
    input: obj({}),
    annotations: READ,
    run: (ctx, p) => ({
      user: { id: p.user.id, username: p.user.username, role: p.user.role, staff: !!p.user.is_staff, url: abs(ctx, userPath(p.user)) },
      scopes: [...p.scopes],
      connection: p.clientName,
      board: { title: ctx.settings.get("board.title"), url: ctx.config.publicUrl },
    }),
  },
  {
    name: "forum_overview",
    title: "Forum overview",
    description: "Lists all categories and forums (boards) you can read with their ids, descriptions, subforums, topic/post counts and latest topic, plus board-wide statistics. Use it to learn the structure and the forum_id values other tools take.",
    scope: "forum.read",
    input: obj({}),
    annotations: READ,
    run: (ctx, p) => {
      const s = stats(ctx, p.user);
      return {
        board: { title: ctx.settings.get("board.title"), description: ctx.settings.get("board.description"), url: ctx.config.publicUrl },
        stats: { topics: s.topics, posts: s.posts, members: s.members, newest_member: s.newest?.username ?? null },
        categories: listCategories(ctx, p.user).map((c) => ({
          id: c.id,
          name: c.name,
          forums: c.forums.map((f) => forumOut(ctx, f)),
        })),
      };
    },
  },
  {
    name: "whats_new",
    title: "What's new",
    description: "New topics and replies since a point in time, oldest first — the main tool for keeping up with the forum and for finding questions to answer. Call it first. `since` takes an ISO date, unix seconds, or the `cursor` returned by the previous call (pass it back next time to continue exactly where you stopped; default: last 7 days). Returns excerpts; use get_topic for full threads. For moderators it also reports posts waiting for approval, open reports and new members. If `more` is true, call again with the returned cursor.",
    scope: "forum.read",
    input: obj({
      since: { type: ["string", "integer"], description: "ISO 8601 date/time, unix seconds, or a cursor from a previous call" },
      limit: { type: "integer", minimum: 1, maximum: 200, description: "max posts to return (default 50)" },
    }),
    annotations: READ,
    run: (ctx, p, a) => {
      const since = parseSince(a.since);
      const limit = int(a, "limit", { min: 1, max: 200, dflt: 50 })!;
      // Ask from one second earlier and drop what the cursor already covered,
      // so posts sharing the cursor's second are never skipped.
      const r = whatsNew(ctx, p.user, since.afterId ? since.ts - 1 : since.ts, limit + 25);
      const fresh = r.posts.filter((x) => x.created_at > since.ts || (x.created_at === since.ts && x.id > since.afterId));
      const posts = fresh.slice(0, limit);
      const more = fresh.length > limit || r.more;
      const last = posts[posts.length - 1];
      const out: Json = {
        since: iso(since.ts),
        cursor: last ? `${last.created_at}:${last.id}` : since.afterId ? `${since.ts}:${since.afterId}` : String(since.ts),
        more,
        posts: posts.map((x) => ({
          ...postOut(ctx, x, false),
          topic: { id: x.topic_id, subject: x.subject, url: abs(ctx, topicPath({ id: x.topic_id, slug: x.topic_slug })) },
          new_topic: !!x.is_first,
          forum_id: x.forum_id,
        })),
      };
      if (isMod(p.user)) {
        out.pending_approval = r.pending;
        out.open_reports = r.openReports;
        out.new_members = r.members.map((m) => ({ id: m.id, username: m.username, registered_at: iso(m.created_at), status: m.status, url: abs(ctx, userPath(m)) }));
      }
      return out;
    },
  },
  {
    name: "list_topics",
    title: "List topics",
    description: "Lists topics, most recently active first. With forum_id: topics of that forum (pinned first). Without: recent topics across all forums. unanswered=true returns only topics nobody replied to yet — useful for finding questions that need an answer.",
    scope: "forum.read",
    input: obj({
      forum_id: ID("limit to this forum"),
      unanswered: { type: "boolean", description: "only topics without any reply" },
      page: { type: "integer", minimum: 1, description: "page number (default 1)" },
    }),
    annotations: READ,
    run: (ctx, p, a) => {
      const forumId = int(a, "forum_id", { min: 1 });
      const page = int(a, "page", { min: 1, dflt: 1 })!;
      const size = topicsPerPage(ctx);
      let total: number;
      let topics: TopicRow[];
      if (forumId && !bool(a, "unanswered")) {
        getForum(ctx, p.user, forumId);
        ({ total, topics } = listTopics(ctx, p.user, forumId, page, size));
      } else if (forumId) {
        getForum(ctx, p.user, forumId);
        const all = recentTopics(ctx, p.user, { unanswered: true, limit: 1000 }).topics.filter((t) => t.forum_id === forumId);
        total = all.length;
        topics = all.slice((page - 1) * size, page * size);
      } else {
        ({ total, topics } = recentTopics(ctx, p.user, { unanswered: !!bool(a, "unanswered"), limit: size, offset: (page - 1) * size }));
      }
      return { page, pages: Math.max(1, Math.ceil(total / size)), total, topics: topics.map((t) => topicOut(ctx, t)) };
    },
  },
  {
    name: "get_topic",
    title: "Read a topic",
    description: "Returns a topic (thread) with its posts in full Markdown, oldest first, with attachments. Long threads are paged; `pages` tells how many there are. Pass post_id instead of page to open the page that contains that post (e.g. from a /post/<id> link).",
    scope: "forum.read",
    input: obj({
      topic_id: ID("topic id"),
      page: { type: "integer", minimum: 1, description: "page number (default 1)" },
      post_id: ID("open the page containing this post"),
    }),
    annotations: READ,
    run: (ctx, p, a) => {
      const size = perPage(ctx);
      let topic: Topic;
      let page = int(a, "page", { min: 1, dflt: 1 })!;
      const postId = int(a, "post_id", { min: 1 });
      if (postId) {
        const loc = locatePost(ctx, p.user, postId, size);
        topic = loc.topic;
        page = loc.page;
      } else {
        topic = getTopic(ctx, p.user, reqInt(a, "topic_id"));
      }
      const forum = getForum(ctx, p.user, topic.forum_id);
      const { total, posts } = listPosts(ctx, p.user, topic.id, page, size);
      const att = attachmentsOut(ctx, posts.map((x) => x.id));
      const poll = getPoll(ctx, topic.id, p.user);
      return {
        topic: { ...topicOut(ctx, topic), forum: forum.name, ...(poll ? { poll: pollOut(poll) } : {}) },
        page,
        pages: Math.max(1, Math.ceil(total / size)),
        posts: posts.map((x) => ({
          ...postOut(ctx, x, true),
          ...(x.id === topic.solved_post_id ? { solution: true } : {}),
          ...(att.get(x.id) ? { attachments: att.get(x.id) } : {}),
        })),
      };
    },
  },
  {
    name: "get_post",
    title: "Read a post",
    description: "Returns one post in full Markdown with its topic subject and attachments.",
    scope: "forum.read",
    input: obj({ post_id: ID("post id") }, ["post_id"]),
    annotations: READ,
    run: (ctx, p, a) => {
      const post = getPost(ctx, p.user, reqInt(a, "post_id"));
      const topic = getTopic(ctx, p.user, post.topic_id);
      const att = attachmentsOut(ctx, [post.id]).get(post.id);
      return {
        post: { ...postOut(ctx, post, true), ...(att ? { attachments: att } : {}), first_post: post.id === topic.first_post_id },
        topic: topicOut(ctx, topic),
      };
    },
  },
  {
    name: "search",
    title: "Search",
    description: "Full-text search over all posts (diacritics-insensitive, word prefixes match, all words required). Use it before answering a question: earlier threads often contain the answer. Returns matching posts with highlighted snippets (**…**); open interesting ones with get_topic(post_id=…).",
    scope: "forum.read",
    input: obj({
      query: { type: "string", minLength: 1, maxLength: 200, description: "search words" },
      forum_id: ID("limit to this forum"),
      author: { type: "string", description: "only posts by this username" },
      topics_only: { type: "boolean", description: "search only topic subjects and first posts" },
      limit: { type: "integer", minimum: 1, maximum: 100, description: "default 20" },
      offset: { type: "integer", minimum: 0, description: "for paging" },
    }, ["query"]),
    annotations: READ,
    run: (ctx, p, a) => {
      const q = str(a, "query", { required: true, max: 200 })!;
      const limit = int(a, "limit", { min: 1, max: 100, dflt: 20 })!;
      const offset = int(a, "offset", { min: 0, dflt: 0 })!;
      const r = search(ctx, p.user, q, { forumId: int(a, "forum_id", { min: 1 }), author: str(a, "author", { max: 100 }), topicsOnly: !!bool(a, "topics_only"), limit, offset });
      return {
        total: r.total,
        offset,
        hits: r.hits.map((h) => ({
          post_id: h.post_id,
          topic_id: h.topic_id,
          subject: h.subject,
          forum_id: h.forum_id,
          author: h.author_name,
          created_at: iso(h.created_at),
          first_post: !!h.is_first,
          snippet: h.snippet.replace(/\u0002/g, "**").replace(/\u0003/g, "**"),
          url: abs(ctx, postPath(h.post_id)),
        })),
      };
    },
  },
  {
    name: "get_user",
    title: "User profile",
    description: "Public profile of a member (by user_id or username) with their latest posts. Email addresses are never returned.",
    scope: "forum.read",
    input: obj({ user_id: ID("user id"), username: { type: "string", description: "username (alternative to user_id)" } }),
    annotations: READ,
    run: (ctx, p, a) => {
      const id = int(a, "user_id", { min: 1 });
      const name = str(a, "username", { max: 100 });
      if (!id && !name) throw new ArgError("user_id or username is required");
      const u = id ? getUser(ctx, id) : getUserByName(ctx, name!);
      if (!u || u.status === "deleted" || (u.status === "pending" && !isMod(p.user))) throw new ForumError("not_found", "user_not_found");
      const posts = userPosts(ctx, p.user, u.id, 10, 0);
      return {
        user: {
          id: u.id, username: u.username, title: u.title, role: u.role, staff: !!u.is_staff, posts: u.num_posts,
          registered_at: iso(u.created_at), last_post_at: iso(u.last_post_at),
          ...(u.status !== "active" ? { status: u.status } : {}),
          url: abs(ctx, userPath(u)),
        },
        recent_posts: posts.map((x) => ({ ...postOut(ctx, x, false), topic: { id: x.topic_id, subject: x.subject } })),
      };
    },
  },

  // ---- forum.write ------------------------------------------------------
  {
    name: "create_topic",
    title: "Start a topic",
    description: "Starts a new topic in a forum under your name. Body is Markdown. Search first to avoid duplicates. The post is public immediately unless your account is subject to moderation (then `status` is 'pending'). Subscribers get an email. Optionally attach a poll.",
    scope: "forum.write",
    input: obj({
      forum_id: ID("forum to post in (see forum_overview)"),
      subject: { type: "string", minLength: 3, maxLength: 120 },
      body: { type: "string", minLength: 1, description: "Markdown" },
      poll: {
        type: "object",
        description: "optional poll shown above the topic",
        properties: {
          question: { type: "string", minLength: 1, maxLength: 255 },
          options: { type: "array", items: { type: "string", minLength: 1, maxLength: 200 }, minItems: 2, maxItems: 20 },
          max_choices: { type: "integer", minimum: 1, description: "how many options one member may pick (default 1)" },
          days: { type: "integer", minimum: 1, maximum: 3650, description: "close the poll after this many days (default: never)" },
        },
        required: ["question", "options"],
        additionalProperties: false,
      },
    }, ["forum_id", "subject", "body"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: (ctx, p, a) => {
      const pl = a.poll;
      if (pl !== undefined && (typeof pl !== "object" || pl === null || !Array.isArray(pl.options))) throw new ArgError("poll must be an object with question and options");
      const days = pl ? int(pl, "days", { min: 1, max: 3650 }) : undefined;
      const poll = pl ? {
        question: str(pl, "question", { required: true, max: 255 })!,
        options: (pl.options as unknown[]).map((o) => { if (typeof o !== "string") throw new ArgError("poll options must be strings"); return o; }),
        maxChoices: int(pl, "max_choices", { min: 1, max: 20 }),
        endsAt: days ? Math.floor(Date.now() / 1000) + days * 86400 : null,
      } : null;
      const r = createTopic(ctx, p.user, "mcp", { forumId: reqInt(a, "forum_id"), subject: str(a, "subject", { required: true, max: 200 })!, body: str(a, "body", { required: true })!, poll });
      return { topic: topicOut(ctx, r.topic), post: postOut(ctx, r.post, false), status: r.post.status };
    },
  },
  {
    name: "reply",
    title: "Reply to a topic",
    description: "Posts a reply to a topic under your name. Body is Markdown; quote with '> ' lines and link earlier threads by URL. Read the whole topic (get_topic) before replying. Subscribers get an email. `status` is 'pending' if the reply waits for moderator approval.",
    scope: "forum.write",
    input: obj({ topic_id: ID("topic to reply to"), body: { type: "string", minLength: 1, description: "Markdown" } }, ["topic_id", "body"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: (ctx, p, a) => {
      const post = createReply(ctx, p.user, "mcp", { topicId: reqInt(a, "topic_id"), body: str(a, "body", { required: true })! });
      const topic = getTopic(ctx, p.user, post.topic_id);
      return { post: postOut(ctx, post, false), topic: topicOut(ctx, topic), status: post.status };
    },
  },
  {
    name: "vote",
    title: "Vote in a poll",
    description: "Votes in the poll of a topic (see `poll` in get_topic). Pass the ids of the chosen options, at most max_choices of them. You can change a vote only when the poll allows it.",
    scope: "forum.write",
    input: obj({ topic_id: ID("topic with the poll"), option_ids: { type: "array", items: { type: "integer", minimum: 1 }, minItems: 1, maxItems: 20 } }, ["topic_id", "option_ids"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: (ctx, p, a) => {
      if (!Array.isArray(a.option_ids)) throw new ArgError("option_ids must be an array of integers");
      const topic = getTopic(ctx, p.user, reqInt(a, "topic_id"));
      return { poll: pollOut(vote(ctx, p.user, topic, a.option_ids.map(Number).filter(Number.isInteger))) };
    },
  },
  {
    name: "edit_post",
    title: "Edit a post",
    description: "Replaces the Markdown body of a post you wrote (moderators: any post). For the first post of a topic you can also change the subject. The edit is marked on the post.",
    scope: "forum.write",
    input: obj({
      post_id: ID("post to edit"),
      body: { type: "string", minLength: 1, description: "new Markdown body (replaces the old one)" },
      subject: { type: "string", minLength: 3, maxLength: 120, description: "new topic subject (first post only)" },
    }, ["post_id", "body"]),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: (ctx, p, a) => {
      const post = editPost(ctx, p.user, "mcp", reqInt(a, "post_id"), { body: str(a, "body", { required: true })!, subject: str(a, "subject", { max: 200 }) });
      return { post: postOut(ctx, post, false) };
    },
  },
  {
    name: "mark_solved",
    title: "Mark solution",
    description: "Marks a reply as the solution of a topic (topic author or moderator). Pass post_id = null to clear the mark.",
    scope: "forum.write",
    input: obj({ topic_id: ID("topic"), post_id: { type: ["integer", "null"], description: "the reply that solved it, or null to unmark" } }, ["topic_id", "post_id"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: (ctx, p, a) => {
      const postId = a.post_id === null ? null : reqInt(a, "post_id");
      return { topic: topicOut(ctx, markSolved(ctx, p.user, "mcp", reqInt(a, "topic_id"), postId)) };
    },
  },

  // ---- forum.moderate ---------------------------------------------------
  {
    name: "moderation_queue",
    title: "Moderation queue",
    description: "Posts waiting for approval (first posts of new members), oldest first, with full bodies. Approve legitimate ones with approve_post; reject spam with reject_post(spam=true, ban_author=true).",
    scope: "forum.moderate",
    input: obj({}),
    annotations: READ,
    run: (ctx, p) => ({
      posts: moderationQueue(ctx, p.user).map((x) => ({
        ...postOut(ctx, x, true),
        new_topic: !!x.is_first,
        topic: { id: x.topic_id, subject: x.subject },
        author_posts: x.author_posts ?? 0,
        author_registered_at: iso(x.author_since),
      })),
    }),
  },
  {
    name: "list_reports",
    title: "Reported posts",
    description: "Posts members reported to moderators. Resolve with resolve_report after acting (or deciding no action is needed).",
    scope: "forum.moderate",
    input: obj({ include_resolved: { type: "boolean", description: "also list resolved reports (default false)" } }),
    annotations: READ,
    run: (ctx, p, a) => ({
      reports: listReports(ctx, p.user, !bool(a, "include_resolved")).map((r: any) => ({
        id: r.id, post_id: r.post_id, topic_id: r.topic_id, subject: r.subject, reporter: r.reporter, reason: r.reason,
        reported_at: iso(r.created_at), resolved_at: iso(r.resolved_at), post_author: r.author_name, post_status: r.post_status,
        post_excerpt: excerpt(r.body ?? "", 300), url: abs(ctx, postPath(r.post_id)),
      })),
    }),
  },
  {
    name: "approve_post",
    title: "Approve post",
    description: "Publishes a post waiting for approval. The author becomes trusted (later posts skip the queue) and subscribers are notified.",
    scope: "forum.moderate",
    input: obj({ post_id: ID("pending post") }, ["post_id"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: (ctx, p, a) => ({ post: postOut(ctx, approvePost(ctx, p.user, "mcp", reqInt(a, "post_id")), false) }),
  },
  {
    name: "reject_post",
    title: "Reject post",
    description: "Rejects a post (usually from the moderation queue). spam=true marks it as spam; ban_author=true also bans the author and removes all their posts — use that for spam bots.",
    scope: "forum.moderate",
    input: obj({ post_id: ID("post"), spam: { type: "boolean" }, ban_author: { type: "boolean" } }, ["post_id"]),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: (ctx, p, a) => {
      rejectPost(ctx, p.user, "mcp", reqInt(a, "post_id"), { spam: !!bool(a, "spam"), banAuthor: !!bool(a, "ban_author") });
      return { ok: true };
    },
  },
  {
    name: "delete_post",
    title: "Delete post",
    description: "Deletes a post (soft delete — restore_post brings it back). Deleting the first post deletes the whole topic. spam=true marks it as spam.",
    scope: "forum.moderate",
    input: obj({ post_id: ID("post"), spam: { type: "boolean" }, reason: { type: "string", maxLength: 500, description: "kept in the audit log" } }, ["post_id"]),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: (ctx, p, a) => deletePost(ctx, p.user, "mcp", reqInt(a, "post_id"), { spam: !!bool(a, "spam"), reason: str(a, "reason", { max: 500 }) }),
  },
  {
    name: "restore_post",
    title: "Restore post",
    description: "Brings back a deleted post (or a deleted topic, when given its first post).",
    scope: "forum.moderate",
    input: obj({ post_id: ID("post") }, ["post_id"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: (ctx, p, a) => {
      restorePost(ctx, p.user, "mcp", reqInt(a, "post_id"));
      return { ok: true };
    },
  },
  {
    name: "update_topic",
    title: "Update topic",
    description: "Closes/reopens, pins/unpins, renames or moves a topic to another forum. `announcement` pins it at the top of every forum (moderators of the whole board only). Only the given fields change.",
    scope: "forum.moderate",
    input: obj({
      topic_id: ID("topic"),
      closed: { type: "boolean" },
      pinned: { type: "boolean" },
      announcement: { type: "boolean" },
      forum_id: ID("move to this forum"),
      subject: { type: "string", minLength: 3, maxLength: 120 },
    }, ["topic_id"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: (ctx, p, a) => ({
      topic: topicOut(ctx, updateTopic(ctx, p.user, "mcp", reqInt(a, "topic_id"), {
        closed: bool(a, "closed"),
        sticky: bool(a, "announcement") ? 2 : bool(a, "announcement") === false && bool(a, "pinned") === undefined ? 0 : bool(a, "pinned") === undefined ? undefined : bool(a, "pinned") ? 1 : 0,
        forumId: int(a, "forum_id", { min: 1 }), subject: str(a, "subject", { max: 200 }),
      })),
    }),
  },
  {
    name: "ban_user",
    title: "Ban user",
    description: "Bans a member, hides every post they wrote, deletes topics they started and blocks their email address. Meant for spammers; it cannot be undone in one step.",
    scope: "forum.moderate",
    input: obj({ user_id: ID("user to ban"), reason: { type: "string", minLength: 1, maxLength: 200 } }, ["user_id", "reason"]),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: (ctx, p, a) => {
      if (!isMod(p.user)) throw new ForumError("forbidden", "forbidden");
      const r = banUserAndPurge(ctx, p.user, "mcp", reqInt(a, "user_id"), str(a, "reason", { required: true, max: 200 })!);
      return { ok: true, hidden_posts: r.posts };
    },
  },
  {
    name: "resolve_report",
    title: "Resolve report",
    description: "Closes a report after you handled it (or decided no action is needed). Deleting the reported post resolves its reports automatically.",
    scope: "forum.moderate",
    input: obj({ report_id: ID("report") }, ["report_id"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: (ctx, p, a) => {
      const id = reqInt(a, "report_id");
      if (!ctx.db.get("SELECT 1 FROM reports WHERE id = ?", id)) throw new ForumError("not_found", "not_found");
      resolveReport(ctx, p.user, "mcp", id);
      return { ok: true };
    },
  },
];

export function toolsFor(scopes: Set<McpScope>): ToolDef[] {
  return TOOLS.filter((t) => scopes.has(t.scope));
}

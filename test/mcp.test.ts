import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { openDb } from "../src/db/index.js";
import { Settings } from "../src/lib/settings.js";
import { Mailer } from "../src/lib/mail.js";
import { translator } from "../src/lib/i18n.js";
import type { Config } from "../src/config.js";
import type { Ctx } from "../src/forum/types.js";
import { createUser, getUser, adminUpdateUser } from "../src/forum/users.js";
import { createTopic, createReply } from "../src/forum/content.js";
import type { AppEnv } from "../src/web/env.js";
import { mcpRoutes } from "../src/mcp/routes.js";
import { resetRateLimits } from "../src/mcp/net.js";
import { createApiToken, listApiTokens, revokeApiToken, listGrants } from "../src/mcp/tokens.js";
import { parseSince } from "../src/mcp/tools.js";

const ORIGIN = "https://forum.test";

function setup() {
  const db = openDb(":memory:");
  const config: Config = {
    dataDir: "/nonexistent", dbPath: ":memory:", uploadsDir: "/nonexistent/uploads", publicUrl: ORIGIN,
    host: "127.0.0.1", port: 0, secret: "test-secret-0123456789abcdef", trustProxy: 0, noindex: false, themeDir: null,
    mail: { mode: "log", redirectTo: null, from: "noreply@forum.test", smtp: null },
    uploads: { maxBytes: 1024 * 1024, types: [] },
    providers: { google: null, microsoft: null, apple: null },
  };
  const settings = new Settings(db);
  const ctx: Ctx = { db, config, settings, mail: new Mailer(db, config, () => settings.get("board.title")) };
  settings.set("flood.seconds", "0");
  const admin = createUser(ctx, { username: "alice", email: "alice@example.com", password: "password123", emailVerified: true, role: "admin" });
  db.run("UPDATE users SET mcp_scopes = 'forum.read forum.write forum.moderate' WHERE id = ?", admin.id);
  const member = createUser(ctx, { username: "bob", email: "bob@example.com", password: "password123", emailVerified: true });
  db.run("INSERT INTO categories (id, name) VALUES (1, 'Products')");
  db.run("INSERT INTO forums (id, category_id, name, slug, description) VALUES (1, 1, 'Engines', 'engines', 'Engine design')");
  db.run("INSERT INTO forums (id, category_id, name, slug, description) VALUES (2, 1, 'Archive', 'archive', 'Old stuff')");
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("user", null);
    c.set("csrf", "x");
    c.set("t", translator("en"));
    c.set("locale", "en");
    c.set("ip", "203.0.113.9");
    c.set("render", (title, body) => c.html(String(body)));
    await next();
  });
  app.route("/", mcpRoutes(ctx));
  return { ctx, app, admin: getUser(ctx, admin.id)!, member: getUser(ctx, member.id)! };
}

type S = ReturnType<typeof setup>;
let n = 0;
async function call(s: S, tokenValue: string, method: string, params: any = {}, headers: Record<string, string> = {}) {
  const res = await s.app.request("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${tokenValue}`, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }),
  });
  return { status: res.status, body: res.status === 202 ? null : ((await res.json()) as any) };
}
async function tool(s: S, tokenValue: string, name: string, args: any = {}) {
  const r = await call(s, tokenValue, "tools/call", { name, arguments: args });
  expect(r.status).toBe(200);
  return r.body.result ?? r.body;
}

beforeEach(() => resetRateLimits());

describe("personal API tokens", () => {
  it("authenticate /mcp and limit tools to their scopes", async () => {
    const s = setup();
    const readOnly = createApiToken(s.ctx, s.admin, "reader", ["forum.read"]);
    expect(readOnly).toMatch(/^mcpbb_pat_/);
    const list = await call(s, readOnly, "tools/list");
    const names = list.body.result.tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(["whoami", "whats_new", "search", "get_topic"]));
    expect(names).not.toContain("reply");
    expect(names).not.toContain("ban_user");
    for (const t of list.body.result.tools) {
      expect(t.annotations.readOnlyHint).toBe(true);
      expect(t.description.length).toBeGreaterThan(30);
    }
    // a hidden tool cannot be called either
    const denied = await call(s, readOnly, "tools/call", { name: "reply", arguments: { topic_id: 1, body: "x" } });
    expect(denied.body.error.code).toBe(-32602);

    const who = await tool(s, readOnly, "whoami");
    expect(who.structuredContent.user.username).toBe("alice");
    expect(who.structuredContent.scopes).toEqual(["forum.read"]);
    expect(listApiTokens(s.ctx, s.admin.id)).toHaveLength(1);
  });

  it("cannot exceed the user's rights and stop working when rights or the token go", async () => {
    const s = setup();
    expect(() => createApiToken(s.ctx, s.member, "nope", ["forum.read"])).toThrow();
    // moderation is dropped for non-moderators even if the column says so
    s.ctx.db.run("UPDATE users SET mcp_scopes = 'forum.read forum.moderate' WHERE id = ?", s.member.id);
    const bob = getUser(s.ctx, s.member.id)!;
    expect(() => createApiToken(s.ctx, bob, "mod", ["forum.moderate"])).toThrow();
    const ok = createApiToken(s.ctx, bob, "read", ["forum.read"]);
    expect((await call(s, ok, "tools/list")).status).toBe(200);

    // admin takes MCP rights away → token rejected immediately
    adminUpdateUser(s.ctx, s.admin, "web", bob.id, { mcp_scopes: [] });
    expect((await call(s, ok, "tools/list")).status).toBe(401);

    const full = createApiToken(s.ctx, s.admin, "full", ["forum.read", "forum.write", "forum.moderate"]);
    const id = listApiTokens(s.ctx, s.admin.id)[0].id;
    expect((await call(s, full, "tools/list")).status).toBe(200);
    revokeApiToken(s.ctx, s.admin.id, id);
    expect((await call(s, full, "tools/list")).status).toBe(401);
  });

  it("narrowed rights shrink an existing token's tools", async () => {
    const s = setup();
    const full = createApiToken(s.ctx, s.admin, "full", ["forum.read", "forum.write", "forum.moderate"]);
    expect((await call(s, full, "tools/list")).body.result.tools.map((t: any) => t.name)).toContain("approve_post");
    s.ctx.db.run("UPDATE users SET mcp_scopes = 'forum.read' WHERE id = ?", s.admin.id);
    const names = (await call(s, full, "tools/list")).body.result.tools.map((t: any) => t.name);
    expect(names).toContain("search");
    expect(names).not.toContain("approve_post");
    expect(names).not.toContain("reply");
  });
});

describe("tools", () => {
  it("read, write and moderate through MCP", async () => {
    const s = setup();
    const tok = createApiToken(s.ctx, s.admin, "bot", ["forum.read", "forum.write", "forum.moderate"]);

    const ov = await tool(s, tok, "forum_overview");
    expect(ov.isError).toBe(false);
    expect(ov.structuredContent.categories[0].forums.map((f: any) => f.name)).toEqual(["Engines", "Archive"]);
    expect(JSON.parse(ov.content[0].text).board.url).toBe(ORIGIN);

    // a member asks a question from the web
    s.ctx.db.run("UPDATE users SET trusted = 1 WHERE id = ?", s.member.id);
    const { topic } = createTopic(s.ctx, getUser(s.ctx, s.member.id)!, "web", { forumId: 1, subject: "Crack width in shear walls", body: "How do I **evaluate** crack width?" });

    const news = await tool(s, tok, "whats_new", { since: 0 });
    expect(news.structuredContent.posts).toHaveLength(1);
    expect(news.structuredContent.posts[0].new_topic).toBe(true);
    expect(news.structuredContent.posts[0].url).toBe(`${ORIGIN}/post/${topic.first_post_id}`);
    expect(news.structuredContent.pending_approval).toBe(0);
    const cursor = news.structuredContent.cursor;
    expect((await tool(s, tok, "whats_new", { since: cursor })).structuredContent.posts).toHaveLength(0);

    const found = await tool(s, tok, "search", { query: "crack widths" });
    expect(found.structuredContent.total).toBe(0);
    const found2 = await tool(s, tok, "search", { query: "crack evalu" });
    expect(found2.structuredContent.hits[0].topic_id).toBe(topic.id);
    expect(found2.structuredContent.hits[0].snippet).toContain("**");

    const unanswered = await tool(s, tok, "list_topics", { unanswered: true });
    expect(unanswered.structuredContent.topics.map((t: any) => t.id)).toEqual([topic.id]);

    const reply = await tool(s, tok, "reply", { topic_id: topic.id, body: "Use the *crack width* monitor." });
    expect(reply.isError).toBe(false);
    expect(reply.structuredContent.status).toBe("visible");
    const postId = reply.structuredContent.post.id;
    expect(s.ctx.db.value("SELECT via FROM posts WHERE id = ?", postId)).toBe("mcp");
    expect(s.ctx.db.value("SELECT COUNT(*) FROM audit_log WHERE via = 'mcp' AND action = 'post.create'")).toBe(1);
    // the asker is subscribed (notify_replies) and gets an email
    expect(s.ctx.db.value("SELECT COUNT(*) FROM mail_outbox WHERE to_addr = 'bob@example.com'")).toBe(1);

    // cursor continues after the question: only the new reply
    const next = await tool(s, tok, "whats_new", { since: cursor });
    expect(next.structuredContent.posts.map((p: any) => p.id)).toEqual([postId]);

    const thread = await tool(s, tok, "get_topic", { topic_id: topic.id });
    expect(thread.structuredContent.posts).toHaveLength(2);
    expect(thread.structuredContent.posts[0].body).toBe("How do I **evaluate** crack width?");
    expect(thread.structuredContent.posts[1].via).toBe("mcp");
    const byPost = await tool(s, tok, "get_topic", { post_id: postId });
    expect(byPost.structuredContent.topic.id).toBe(topic.id);

    const solved = await tool(s, tok, "mark_solved", { topic_id: topic.id, post_id: postId });
    expect(solved.structuredContent.topic.solved_post_id).toBe(postId);
    const edited = await tool(s, tok, "edit_post", { post_id: postId, body: "Use the crack width monitor (see manual 4.2)." });
    expect(edited.isError).toBe(false);

    const moved = await tool(s, tok, "update_topic", { topic_id: topic.id, forum_id: 2, closed: true });
    expect(moved.structuredContent.topic.forum_id).toBe(2);
    expect(moved.structuredContent.topic.closed).toBe(true);

    const profile = await tool(s, tok, "get_user", { username: "bob" });
    expect(profile.structuredContent.user.username).toBe("bob");
    expect(JSON.stringify(profile.structuredContent)).not.toContain("bob@example.com");

    const del = await tool(s, tok, "delete_post", { post_id: postId, reason: "test" });
    expect(del.structuredContent.topicDeleted).toBe(false);
    expect((await tool(s, tok, "restore_post", { post_id: postId })).isError).toBe(false);
  });

  it("moderation queue: approve genuine posts, reject spam and ban", async () => {
    const s = setup();
    const tok = createApiToken(s.ctx, s.admin, "mod", ["forum.read", "forum.moderate"]);
    const newbie = createUser(s.ctx, { username: "newbie", email: "new@example.com", password: "password123", emailVerified: true });
    const spammer = createUser(s.ctx, { username: "spammer", email: "spam@spam.test", password: "password123", emailVerified: true });
    const q1 = createTopic(s.ctx, newbie, "web", { forumId: 1, subject: "Question about meshing", body: "Hello" });
    const q2 = createTopic(s.ctx, spammer, "web", { forumId: 1, subject: "Cheap watches", body: "buy now" });
    expect(q1.post.status).toBe("pending");

    const news = await tool(s, tok, "whats_new", { since: 0 });
    expect(news.structuredContent.pending_approval).toBe(2);
    expect(news.structuredContent.new_members.map((m: any) => m.username)).toEqual(expect.arrayContaining(["newbie", "spammer"]));

    const queue = await tool(s, tok, "moderation_queue");
    expect(queue.structuredContent.posts.map((p: any) => p.id)).toEqual([q1.post.id, q2.post.id]);
    expect((await tool(s, tok, "approve_post", { post_id: q1.post.id })).isError).toBe(false);
    expect((await tool(s, tok, "reject_post", { post_id: q2.post.id, spam: true, ban_author: true })).isError).toBe(false);
    expect(getUser(s.ctx, spammer.id)!.status).toBe("banned");
    expect(getUser(s.ctx, newbie.id)!.trusted).toBe(1);
    expect((await tool(s, tok, "moderation_queue")).structuredContent.posts).toHaveLength(0);
    expect(s.ctx.db.value("SELECT COUNT(*) FROM bans WHERE value = 'spam@spam.test'")).toBe(1);

    // without forum.write the moderator token cannot post
    const r = await call(s, tok, "tools/call", { name: "reply", arguments: { topic_id: q1.topic.id, body: "hi" } });
    expect(r.body.error.code).toBe(-32602);
  });

  it("reports forum errors as tool errors", async () => {
    const s = setup();
    const tok = createApiToken(s.ctx, s.admin, "bot", ["forum.read", "forum.write"]);
    const missing = await tool(s, tok, "get_topic", { topic_id: 999 });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toBe("not_found: This topic doesn't exist or was removed.");
    const bad = await tool(s, tok, "reply", { topic_id: "abc", body: "x" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/^invalid_argument:/);
    const empty = await tool(s, tok, "create_topic", { forum_id: 1, subject: "Hi", body: "short subject" });
    expect(empty.isError).toBe(true);
    expect(empty.content[0].text).toContain("too short");
  });

  it("closed topics and locked forums are enforced for members", async () => {
    const s = setup();
    s.ctx.db.run("UPDATE users SET mcp_scopes = 'forum.read forum.write', trusted = 1 WHERE id = ?", s.member.id);
    const bob = getUser(s.ctx, s.member.id)!;
    const tok = createApiToken(s.ctx, bob, "bob", ["forum.read", "forum.write"]);
    const { topic } = createTopic(s.ctx, s.admin, "web", { forumId: 1, subject: "Announcement", body: "Read me" });
    s.ctx.db.run("UPDATE topics SET closed = 1 WHERE id = ?", topic.id);
    const r = await tool(s, tok, "reply", { topic_id: topic.id, body: "me too" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("closed");
    const mod = await call(s, tok, "tools/call", { name: "approve_post", arguments: { post_id: 1 } });
    expect(mod.body.error.code).toBe(-32602);
  });
});

describe("protocol", () => {
  it("speaks the 2026-07-28 stateless protocol and legacy batches", async () => {
    const s = setup();
    const tok = createApiToken(s.ctx, s.admin, "bot", ["forum.read"]);
    const meta = { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } };
    const disc = await call(s, tok, "server/discover", meta, { "mcp-protocol-version": "2026-07-28" });
    expect(disc.body.result.supportedVersions).toEqual(["2026-07-28"]);
    const list = await call(s, tok, "tools/list", meta, { "mcp-protocol-version": "2026-07-28" });
    expect(list.body.result.resultType).toBe("complete");
    expect(list.body.result.ttlMs).toBe(300000);
    const mismatch = await call(s, tok, "tools/list", meta, { "mcp-protocol-version": "2025-06-18" });
    expect(mismatch.status).toBe(400);
    const unsupported = await call(s, tok, "tools/list", {}, { "mcp-protocol-version": "1999-01-01" });
    expect(unsupported.status).toBe(400);

    const note = await s.app.request("/mcp", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tok}` },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(note.status).toBe(202);

    const batch = await s.app.request("/mcp", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tok}` },
      body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "tools/list" }]),
    });
    const arr = (await batch.json()) as any[];
    expect(arr.map((x) => x.id)).toEqual([1, 2]);
    expect((await call(s, tok, "nope/method")).body.error.code).toBe(-32601);

    const parse = await s.app.request("/mcp", { method: "POST", headers: { authorization: `Bearer ${tok}` }, body: "{not json" });
    expect(parse.status).toBe(400);
    const evil = await s.app.request("/mcp", { method: "POST", headers: { authorization: `Bearer ${tok}`, origin: "https://evil.test" }, body: "{}" });
    expect(evil.status).toBe(403);
  });

  it("parses since values", () => {
    expect(parseSince(1700000000)).toEqual({ ts: 1700000000, afterId: 0 });
    expect(parseSince(1700000000123)).toEqual({ ts: 1700000000, afterId: 0 });
    expect(parseSince("1700000000:42")).toEqual({ ts: 1700000000, afterId: 42 });
    expect(parseSince("2026-11-01T00:00:00Z").ts).toBe(Date.parse("2026-11-01T00:00:00Z") / 1000);
    expect(() => parseSince("yesterday")).toThrow();
  });

  it("lists grants for the profile page", () => {
    const s = setup();
    expect(listGrants(s.ctx, s.admin.id)).toEqual([]);
  });
});

/**
 * Private forums and groups, subforums, moderators of single forums, polls,
 * private messages, signatures and avatars.
 */
import { describe, expect, it } from "vitest";
import { createApp } from "../src/web/app.js";
import { createUser, getUser, getUserByName } from "../src/forum/users.js";
import { createReply, createTopic, saveCategory, saveForum, search } from "../src/forum/content.js";
import { saveGroup, setGroupMember } from "../src/forum/access.js";
import { TOOLS } from "../src/mcp/tools.js";
import type { Ctx, User } from "../src/forum/types.js";
import { Browser, testCtx } from "./helpers.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

function setup() {
  const ctx = testCtx();
  const app = createApp(ctx);
  const admin = createUser(ctx, { username: "Alice", email: "alice@example.com", password: "alicepass1", emailVerified: true, role: "admin" });
  const member = (name: string) => {
    const u = createUser(ctx, { username: name, email: `${name.toLowerCase()}@example.com`, password: `${name.toLowerCase()}pass1`, emailVerified: true });
    ctx.db.run("UPDATE users SET trusted = 1 WHERE id = ?", u.id);
    return getUser(ctx, u.id)!;
  };
  const cat = saveCategory(ctx, admin, { name: "Products" });
  const engines = saveForum(ctx, admin, { categoryId: cat, name: "Engines", description: "Engine design" });
  const tips = saveForum(ctx, admin, { categoryId: null, parentId: engines, name: "Tips", description: "Short tips" });
  const team = saveGroup(ctx, admin, { name: "Team" });
  const staff = saveForum(ctx, admin, { categoryId: cat, name: "Staff room", description: "Internal", access: "groups", groupIds: [team] });
  const drafts = saveForum(ctx, admin, { categoryId: null, parentId: staff, name: "Drafts", description: "" });
  const lounge = saveForum(ctx, admin, { categoryId: cat, name: "Lounge", description: "", access: "members" });
  return { ctx, app, admin, member, cat, engines, tips, team, staff, drafts, lounge };
}

async function login(b: Browser, login: string, password: string) {
  const r = await b.submit("/login", "/login", { login, password, next: "/" });
  expect(r.status).toBe(302);
}

function tool(ctx: Ctx, user: User, name: string, args: Record<string, unknown> = {}) {
  const t = TOOLS.find((x) => x.name === name)!;
  return t.run(ctx, { user, scopes: new Set(["forum.read", "forum.write", "forum.moderate"]), kind: "personal", clientName: "test", key: "k" }, args) as any;
}

describe("private forums and subforums", () => {
  it("hides a group's forum and its subforums from guests and other members", async () => {
    const s = setup();
    const bob = s.member("Bob"), carol = s.member("Carol");
    setGroupMember(s.ctx, s.admin, s.team, bob.id, true);
    const { topic } = createTopic(s.ctx, s.admin, "web", { forumId: s.staff, subject: "Salary review", body: "Confidential plans" });
    const sub = createTopic(s.ctx, s.admin, "web", { forumId: s.drafts, subject: "Draft notes", body: "Confidential draft" }).topic;
    createTopic(s.ctx, s.admin, "web", { forumId: s.lounge, subject: "Coffee talk", body: "Confidential coffee" });

    // guests: not listed, asked to sign in on a direct link, nothing in search, feeds or the sitemap
    const guest = new Browser(s.app);
    const home = await guest.get("/");
    expect(home.text).not.toContain("Staff room");
    expect(home.text).not.toContain("Lounge");
    expect(home.text).toContain("Tips"); // the public subforum, listed under its parent
    expect((await guest.get(`/forum/${s.staff}/staff-room`)).location).toMatch(/^\/login\?next=/);
    expect((await guest.get(`/topic/${topic.id}/salary-review`)).location).toMatch(/^\/login\?next=/);
    expect((await guest.get(`/viewtopic.php?t=${topic.id}`)).location).toBe(`/login?next=${encodeURIComponent(`/viewtopic.php?t=${topic.id}`)}`);
    expect(search(s.ctx, null, "confidential").total).toBe(0);
    expect((await guest.get("/feed.xml")).text).not.toContain("Confidential");
    expect((await guest.get("/sitemap.xml")).text).not.toContain("salary-review");

    // a member outside the group: the lounge yes, the staff room and its subforum no
    const c = new Browser(s.app);
    await login(c, "Carol", "carolpass1");
    const ch = await c.get("/");
    expect(ch.text).toContain("Lounge");
    expect(ch.text).not.toContain("Staff room");
    expect((await c.get(`/forum/${s.staff}/staff-room`)).status).toBe(404);
    expect((await c.get(`/forum/${s.drafts}/drafts`)).status).toBe(404);
    expect((await c.get(`/topic/${sub.id}/draft-notes`)).status).toBe(404);
    expect(search(s.ctx, carol, "confidential").hits.map((h) => h.subject)).toEqual(["Coffee talk"]);
    expect(() => createReply(s.ctx, carol, "web", { topicId: topic.id, body: "let me in" })).toThrow(/topic_not_found/);
    const overview = tool(s.ctx, carol, "forum_overview");
    expect(JSON.stringify(overview)).not.toContain("Staff room");

    // a member of the group reads both, and the subforum is listed on its parent's page
    const b = new Browser(s.app);
    await login(b, "Bob", "bobpass1");
    expect((await b.get("/")).text).toContain("Staff room");
    const page = await b.get(`/forum/${s.staff}/staff-room`);
    expect(page.status).toBe(200);
    expect(page.text).toContain("Drafts");
    expect((await b.get(`/topic/${sub.id}/draft-notes`)).status).toBe(200);
    expect(search(s.ctx, bob, "confidential").total).toBe(3);
    expect(JSON.stringify(tool(s.ctx, bob, "forum_overview"))).toContain("Drafts");
  });

  it("mails subscribers only while they may still read the forum", () => {
    const s = setup();
    const bob = s.member("Bob");
    setGroupMember(s.ctx, s.admin, s.team, bob.id, true);
    const { topic } = createTopic(s.ctx, s.admin, "web", { forumId: s.staff, subject: "Plans", body: "Body" });
    s.ctx.db.run("INSERT INTO subscriptions (user_id, topic_id) VALUES (?, ?)", bob.id, topic.id);
    setGroupMember(s.ctx, s.admin, s.team, bob.id, false);
    createReply(s.ctx, s.admin, "web", { topicId: topic.id, body: "Update" });
    expect(s.ctx.db.value("SELECT COUNT(*) FROM mail_outbox WHERE to_addr = 'bob@example.com'")).toBe(0);
  });

  it("refuses to put a forum inside its own subforum, and admins manage groups", async () => {
    const s = setup();
    expect(() => saveForum(s.ctx, s.admin, { id: s.staff, categoryId: s.cat, parentId: s.drafts, name: "Staff room", description: "", access: "groups" })).toThrow(/forum_parent_loop/);
    const a = new Browser(s.app);
    await login(a, "Alice", "alicepass1");
    s.member("Dave");
    const add = await a.submit(`/admin/groups/${s.team}`, `/admin/groups/${s.team}/members`, { add: "Dave" });
    expect(add.status).toBe(302);
    expect(s.ctx.db.value("SELECT COUNT(*) FROM group_members WHERE group_id = ?", s.team)).toBe(1);
    expect((await a.get("/admin/forums")).text).toContain("Drafts");
    const groups = await a.get("/admin/groups");
    expect(groups.status).toBe(200);
    expect(groups.text).toContain("Team");
    expect((await a.get("/admin")).text).toContain('name="messages.enabled"');
    // turning private messages off hides them
    await a.submit("/admin", "/admin", { "board.title": "Board", "signatures.enabled": "1", "avatars.enabled": "1" });
    expect(s.ctx.settings.bool("messages.enabled")).toBe(false);
    expect((await a.get("/messages")).status).toBe(404);
  });
});

describe("moderators of single forums", () => {
  it("moderate their forum and nothing else", async () => {
    const s = setup();
    const carol = s.member("Carol");
    saveForum(s.ctx, s.admin, { id: s.engines, categoryId: s.cat, name: "Engines", description: "Engine design", moderatorIds: [carol.id] });
    const newbie = createUser(s.ctx, { username: "Newbie", email: "new@example.com", password: "newbiepass1", emailVerified: true });
    const here = createTopic(s.ctx, newbie, "web", { forumId: s.engines, subject: "First question", body: "Hello there" });
    const there = createTopic(s.ctx, getUserByName(s.ctx, "Newbie")!, "mcp", { forumId: s.lounge, subject: "Other question", body: "Hello lounge" });
    expect(here.post.status).toBe("pending");

    const c = new Browser(s.app);
    await login(c, "Carol", "carolpass1");
    const queue = await c.get("/moderation");
    expect(queue.status).toBe(200);
    expect(queue.text).toContain("First question");
    expect(queue.text).not.toContain("Other question");
    expect((await c.submit("/moderation", `/moderation/post/${here.post.id}/approve`, {})).status).toBe(302);
    expect(s.ctx.db.value("SELECT status FROM posts WHERE id = ?", here.post.id)).toBe("visible");
    expect((await c.submit("/moderation", `/moderation/post/${there.post.id}/approve`, {})).status).toBe(403);
    // the forum page names its moderators
    expect((await c.get(`/forum/${s.engines}/engines`)).text).toContain("Carol");
    // announcements in every forum are for board moderators only
    const r = await c.submit(`/topic/${here.topic.id}/first-question`, `/topic/${here.topic.id}/moderate`, { sticky: "2" });
    expect(r.status).toBe(403);
    expect((await c.submit(`/topic/${here.topic.id}/first-question`, `/topic/${here.topic.id}/moderate`, { sticky: "1" })).status).toBe(302);
  });

  it("show a board-wide announcement at the top of every forum", async () => {
    const s = setup();
    const { topic } = createTopic(s.ctx, s.admin, "web", { forumId: s.engines, subject: "Maintenance tonight", body: "Down at 22:00" });
    const a = new Browser(s.app);
    await login(a, "Alice", "alicepass1");
    await a.submit(`/topic/${topic.id}/maintenance-tonight`, `/topic/${topic.id}/moderate`, { sticky: "2" });
    const lounge = await a.get(`/forum/${s.lounge}/lounge`);
    expect(lounge.text).toContain("Maintenance tonight");
  });
});

describe("polls", () => {
  it("creates a poll with a topic, takes one vote per member and shows results", async () => {
    const s = setup();
    s.member("Bob");
    const b = new Browser(s.app);
    await login(b, "Bob", "bobpass1");
    const r = await b.submit(`/forum/${s.engines}/new`, `/forum/${s.engines}/new`, {
      subject: "Best mesher?", body: "Vote please", poll_question: "Which mesher?", poll_options: "Gmsh\nNetgen\n\nGmsh", poll_max: "1",
    });
    expect(r.status).toBe(302);
    const topicId = s.ctx.db.value<number>("SELECT id FROM topics WHERE subject = 'Best mesher?'")!;
    const options = s.ctx.db.all<{ id: number; text: string }>("SELECT id, text FROM poll_options WHERE topic_id = ? ORDER BY position", topicId);
    expect(options.map((o) => o.text)).toEqual(["Gmsh", "Netgen"]);
    const page = await b.get(`/topic/${topicId}/best-mesher`);
    expect(page.text).toContain("Which mesher?");
    expect((await b.submit(`/topic/${topicId}/best-mesher`, `/topic/${topicId}/vote`, { option: String(options[1].id) })).location).toBe(`/topic/${topicId}/best-mesher#poll`);
    expect(s.ctx.db.all("SELECT text, votes FROM poll_options WHERE topic_id = ? ORDER BY position", topicId)).toEqual([{ text: "Gmsh", votes: 0 }, { text: "Netgen", votes: 1 }]);
    const again = await b.submit(`/topic/${topicId}/best-mesher`, `/topic/${topicId}/vote`, { option: String(options[0].id) });
    expect(again.location).toContain("error=poll_voted");
    expect((await b.get(`/topic/${topicId}/best-mesher`)).text).toContain("100 %");
    // and through MCP
    const t = tool(s.ctx, s.admin, "get_topic", { topic_id: topicId });
    expect(t.topic.poll).toMatchObject({ question: "Which mesher?", total_votes: 1 });
    expect(tool(s.ctx, s.admin, "vote", { topic_id: topicId, option_ids: [options[0].id] }).poll.total_votes).toBe(2);
  });
});

describe("private messages", () => {
  it("sends, lists, reads and answers messages; new members may write only to staff", async () => {
    const s = setup();
    s.member("Bob");
    s.member("Carol");
    const b = new Browser(s.app);
    await login(b, "Bob", "bobpass1");
    const sent = await b.submit("/messages/new", "/messages/new", { to: "Carol", subject: "Lunch?", body: "Shall we meet at **noon**?" });
    expect(sent.status).toBe(302);
    expect(s.ctx.db.value("SELECT COUNT(*) FROM mail_outbox WHERE to_addr = 'carol@example.com'")).toBe(1);

    const c = new Browser(s.app);
    await login(c, "Carol", "carolpass1");
    const inbox = await c.get("/messages");
    expect(inbox.text).toContain("Lunch?");
    expect(inbox.text).toMatch(/class="dot-count">1</);
    const id = s.ctx.db.value<number>("SELECT id FROM messages WHERE subject = 'Lunch?'")!;
    const conv = await c.get(`/messages/${id}`);
    expect(conv.text).toContain("<strong>noon</strong>");
    expect((await c.get("/messages")).text).not.toMatch(/class="dot-count"/);
    expect((await c.submit(`/messages/${id}`, `/messages/${id}/reply`, { body: "Yes!" })).status).toBe(302);
    expect(s.ctx.db.all("SELECT subject, thread_id FROM messages ORDER BY id")).toEqual([{ subject: "Lunch?", thread_id: id }, { subject: "Re: Lunch?", thread_id: id }]);

    // a third member cannot open the conversation
    s.member("Eve");
    const e = new Browser(s.app);
    await login(e, "Eve", "evepass1");
    expect((await e.get(`/messages/${id}`)).status).toBe(404);

    // untrusted members: only to staff
    createUser(s.ctx, { username: "Newbie", email: "n@example.com", password: "newbiepass1", emailVerified: true });
    const n = new Browser(s.app);
    await login(n, "Newbie", "newbiepass1");
    expect((await n.submit("/messages/new", "/messages/new", { to: "Carol", subject: "Hi", body: "Buy now" })).text).toContain("only the moderators");
    expect((await n.submit("/messages/new", "/messages/new", { to: "Alice", subject: "Help", body: "Please help" })).status).toBe(302);

    // deleting: gone for one side only
    await c.submit(`/messages/${id}`, `/messages/${id}/delete`, {});
    expect((await c.get(`/messages/${id}`)).status).toBe(404);
    expect((await b.get(`/messages/${id}`)).status).toBe(200);
  });
});

describe("signatures and avatars", () => {
  it("shows a trusted member's signature and serves an uploaded avatar", async () => {
    const s = setup();
    const bob = s.member("Bob");
    const b = new Browser(s.app);
    await login(b, "Bob", "bobpass1");
    expect((await b.submit("/settings", "/settings/signature", { signature: "Engineer at *Acme*" })).status).toBe(302);
    createTopic(s.ctx, getUser(s.ctx, bob.id)!, "web", { forumId: s.engines, subject: "Signed topic", body: "With a signature" });
    const topicId = s.ctx.db.value<number>("SELECT id FROM topics WHERE subject = 'Signed topic'");
    expect((await b.get(`/topic/${topicId}/signed-topic`)).text).toContain("Engineer at <em>Acme</em>");
    expect((await b.submit("/settings", "/settings/signature", { signature: "1\n2\n3\n4\n5\n6" })).text).toContain("too many lines");

    // avatar: multipart upload with the session cookie and the form's CSRF token
    const settings = await b.get("/settings");
    const csrf = settings.text.match(/name="_csrf" value="([^"]+)"/)![1];
    const form = new FormData();
    form.set("_csrf", csrf);
    form.set("avatar", new File([PNG], "me.png", { type: "image/png" }));
    const encoded = new Response(form);
    const body = Buffer.from(await encoded.arrayBuffer());
    const up = await s.app.request("http://forum.test/settings/avatar", {
      method: "POST", body,
      headers: {
        host: "forum.test", cookie: [...b.cookies].map(([k, v]) => `${k}=${v}`).join("; "),
        "content-type": encoded.headers.get("content-type")!, "content-length": String(body.length),
      },
    });
    expect(up.status).toBe(302);
    const file = s.ctx.db.value<string>("SELECT avatar FROM users WHERE id = ?", bob.id)!;
    expect(file).toMatch(/^\d+-[\w-]+\.png$/);
    const img = await b.get(`/avatars/${file}`);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect((await b.get(`/topic/${topicId}/signed-topic`)).text).toContain(`/avatars/${file}`);
    expect((await b.get("/avatars/..%2Fforum.db")).status).toBe(404);
  });
});

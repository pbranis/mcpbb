import { describe, expect, it } from "vitest";
import { createApp } from "../src/web/app.js";
import { createUser, getUserByName } from "../src/forum/users.js";
import { saveCategory, saveForum } from "../src/forum/content.js";
import { Browser, testCtx } from "./helpers.js";

function setup() {
  const ctx = testCtx();
  const app = createApp(ctx);
  const admin = createUser(ctx, { username: "Alice", email: "alice@example.com", password: "alicepass1", emailVerified: true, role: "admin" });
  const cat = saveCategory(ctx, admin, { name: "Products" });
  const forumId = saveForum(ctx, admin, { categoryId: cat, name: "Engines", description: "Engine design" });
  return { ctx, app, admin, forumId };
}

async function login(b: Browser, login: string, password: string) {
  const r = await b.submit("/login", "/login", { login, password, next: "/" });
  expect(r.status).toBe(302);
  return r;
}

describe("web", () => {
  it("renders the index and forum pages", async () => {
    const { app, forumId } = setup();
    const b = new Browser(app);
    const home = await b.get("/");
    expect(home.status).toBe(200);
    expect(home.text).toContain("Engines");
    const forum = await b.get(`/forum/${forumId}`);
    expect(forum.status).toBe(301);
    expect(forum.location).toBe(`/forum/${forumId}/engines`);
    expect((await b.get(`/forum/${forumId}/engines`)).text).toContain("Engine design");
  });

  it("rejects form posts without a CSRF token", async () => {
    const { app } = setup();
    const b = new Browser(app);
    const r = await b.req("POST", "/login", { login: "Alice", password: "alicepass1" });
    expect(r.status).toBe(403);
  });

  it("registers, verifies by email, premoderates the first post, approves it", async () => {
    const { ctx, app, forumId } = setup();
    const guest = new Browser(app);
    const reg = await guest.submit("/register", "/register", { username: "Bob", email: "bob@example.com", password: "bobpass12", password2: "bobpass12" });
    expect(reg.status).toBe(200);
    const bob = getUserByName(ctx, "Bob")!;
    expect(bob.status).toBe("pending");
    const mail = ctx.db.get<{ text: string }>("SELECT text FROM mail_outbox WHERE to_addr = 'bob@example.com'")!;
    const link = mail.text.match(/http:\/\/forum\.test(\/verify\?token=\S+)/)![1];
    const v = await guest.get(link);
    expect(v.status).toBe(302);
    expect(getUserByName(ctx, "Bob")!.status).toBe("active");

    // first post waits for approval
    const post = await guest.submit(`/forum/${forumId}/new`, `/forum/${forumId}/new`, { subject: "Mesh question", body: "How do I **refine** the mesh?" });
    expect(post.status).toBe(302);
    const topic = ctx.db.get<{ id: number; status: string }>("SELECT id, status FROM topics WHERE subject = 'Mesh question'")!;
    expect(topic.status).toBe("pending");
    const anon = new Browser(app);
    expect((await anon.get(`/topic/${topic.id}/mesh-question`)).status).toBe(404);
    // moderators were notified
    expect(ctx.db.value("SELECT COUNT(*) FROM mail_outbox WHERE subject LIKE 'Waiting for approval%'")).toBe(1);

    const mod = new Browser(app);
    await login(mod, "Alice", "alicepass1");
    const q = await mod.get("/moderation");
    expect(q.text).toContain("Mesh question");
    const postId = ctx.db.value<number>("SELECT first_post_id FROM topics WHERE id = ?", topic.id)!;
    const ok = await mod.submit("/moderation", `/moderation/post/${postId}/approve`, {});
    expect(ok.status).toBe(302);
    const page = await anon.get(`/topic/${topic.id}/mesh-question`);
    expect(page.status).toBe(200);
    expect(page.text).toContain("<strong>refine</strong>");
    expect(getUserByName(ctx, "Bob")!.trusted).toBe(1);

    // a trusted member's reply appears immediately and the subscriber gets an email
    const reply = await mod.submit(`/topic/${topic.id}/mesh-question`, `/topic/${topic.id}/reply`, { body: "Use the *mesh refinement* dialog." });
    expect(reply.status).toBe(302);
    expect(ctx.db.value("SELECT num_replies FROM topics WHERE id = ?", topic.id)).toBe(1);
    expect(ctx.db.value("SELECT COUNT(*) FROM mail_outbox WHERE to_addr = 'bob@example.com' AND subject LIKE 'Re: Mesh question'")).toBe(1);

    // search finds it, without diacritics sensitivity
    const s = await anon.get("/search?q=refinement");
    expect(s.text).toContain("Mesh question");
  });

  it("blocks the honeypot and too-fast submissions", async () => {
    const { app } = setup();
    const b = new Browser(app);
    const page = await b.get("/register");
    const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)![1];
    const ts = page.text.match(/name="_ts" value="([^"]+)"/)![1];
    const fast = await b.req("POST", "/register", { _csrf: csrf, _ts: ts, username: "Eve", email: "eve@example.com", password: "evepass12", password2: "evepass12" });
    expect(fast.status).toBe(400);
    const bot = await b.submit("/register", "/register", { website: "http://spam.example", username: "Eve", email: "eve@example.com", password: "evepass12", password2: "evepass12" });
    expect(bot.status).toBe(400);
  });

  it("logs in with a legacy PunBB hash and upgrades it", async () => {
    const { ctx, app } = setup();
    const { createHash } = await import("node:crypto");
    const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");
    ctx.db.run(
      "INSERT INTO users (username, email, email_verified, password_hash, created_at, trusted) VALUES ('Old', 'old@example.com', 1, ?, 1, 1)",
      `punbb$abc123$${sha1("abc123" + sha1("oldpass99"))}`,
    );
    const b = new Browser(app);
    await login(b, "old@example.com", "oldpass99");
    expect(getUserByName(ctx, "Old")!.password_hash!.startsWith("scrypt$")).toBe(true);
  });

  it("redirects old PunBB URLs", async () => {
    const { ctx, app, admin, forumId } = setup();
    const { createTopic, createReply } = await import("../src/forum/content.js");
    const { topic, post } = createTopic(ctx, admin, "cli", { forumId, subject: "Old topic", body: "x" });
    const r2 = createReply(ctx, admin, "cli", { topicId: topic.id, body: "y" });
    const b = new Browser(app);
    expect((await b.get(`/viewtopic.php?id=${topic.id}`)).location).toBe(`/topic/${topic.id}/old-topic`);
    expect((await b.get(`/viewtopic.php?pid=${r2.id}`)).location).toBe(`/topic/${topic.id}/old-topic#p${r2.id}`);
    expect((await b.get(`/viewforum.php?id=${forumId}&p=2`)).location).toBe(`/forum/${forumId}/engines?page=2`);
    expect((await b.get(`/extern.php?action=feed&tid=${topic.id}&type=rss`)).location).toBe(`/topic/${topic.id}/feed.xml`);
    expect((await b.get(`/topic${topic.id}.html`)).location).toBe(`/topic/${topic.id}/old-topic`);
    expect((await b.get(`/post${post.id}.html`)).status).toBe(301);
    expect((await b.get(`/profile.php?id=${admin.id}`)).location).toBe(`/user/${admin.id}`);
    expect((await b.get("/search.php?action=show_unanswered")).location).toBe("/unanswered");
  });

  it("keeps admin pages for admins only", async () => {
    const { ctx, app } = setup();
    createUser(ctx, { username: "Carol", email: "carol@example.com", password: "carolpass1", emailVerified: true });
    const b = new Browser(app);
    expect((await b.get("/admin")).status).toBe(302);
    await login(b, "Carol", "carolpass1");
    expect((await b.get("/admin")).status).toBe(403);
    expect((await b.get("/moderation")).status).toBe(403);
  });

  it("serves the MCP metadata and protects /mcp", async () => {
    const { app } = setup();
    const b = new Browser(app);
    const meta = await b.get("/.well-known/oauth-protected-resource/mcp");
    expect(meta.status).toBe(200);
    const r = await b.req("POST", "/mcp", undefined, { "content-type": "application/json" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("resource_metadata");
  });
});

describe("attachments", () => {
  it("uploads an image with a post, serves it, and refuses HTML disguised as an image", async () => {
    const { ctx, app, forumId } = setup();
    const b = new Browser(app);
    await login(b, "Alice", "alicepass1");
    const page = await b.get(`/forum/${forumId}/new`);
    const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)![1];
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    const send = async (file: Blob, name: string) => {
      const fd = new FormData();
      fd.set("_csrf", csrf);
      fd.set("subject", "With picture");
      fd.set("body", "See the attachment");
      fd.append("files", file, name);
      const req = new Request(`http://forum.test/forum/${forumId}/new`, { method: "POST", body: fd });
      const body = await req.arrayBuffer();
      return app.request(req.url, {
        method: "POST",
        body,
        headers: {
          host: "forum.test",
          "content-type": req.headers.get("content-type")!,
          "content-length": String(body.byteLength),
          cookie: [...b.cookies].map(([k, v]) => `${k}=${v}`).join("; "),
        },
      });
    };
    const ok = await send(new Blob([png], { type: "image/png" }), "shot.png");
    expect(ok.status).toBe(302);
    const att = ctx.db.get<{ id: number; mime: string; post_id: number }>("SELECT id, mime, post_id FROM attachments")!;
    expect(att.mime).toBe("image/png");
    expect(att.post_id).toBeTruthy();
    const anon = new Browser(app);
    const file = await anon.get(`/attachments/${att.id}/shot.png`);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("image/png");
    expect(file.headers.get("content-security-policy")).toContain("sandbox");

    // an HTML file named .png is sniffed as text/plain and must never be served as HTML
    ctx.db.run("UPDATE users SET last_post_at = NULL");
    const html = await send(new Blob(["<script>alert(1)</script>"], { type: "image/png" }), "evil.png");
    expect(html.status).toBe(302);
    const evil = ctx.db.get<{ id: number; mime: string; filename: string }>("SELECT id, mime, filename FROM attachments ORDER BY id DESC LIMIT 1")!;
    expect(evil.mime).toBe("text/plain");
    const served = await anon.get(`/attachments/${evil.id}/x`);
    expect(served.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  });
});

describe("language switch", () => {
  it("remembers the chosen language in a cookie and in the member profile", async () => {
    const { ctx, app } = setup();
    const b = new Browser(app);
    const r = await b.get("/lang/cs?next=/recent");
    expect(r.status).toBe(302);
    expect(r.location).toBe("/recent");
    expect((await b.get("/recent")).text).toContain("Nejnovější diskuze");
    await login(b, "Alice", "alicepass1");
    await b.get("/lang/en?next=/");
    expect(getUserByName(ctx, "Alice")!.locale).toBe("en");
    expect((await b.get("//evil.example")).status).toBe(404);
    expect((await b.get("/lang/cs?next=//evil.example")).location).toBe("/");
  });
});

import { describe, expect, it } from "vitest";
import { createApp } from "../src/web/app.js";
import { createUser, getUserByName } from "../src/forum/users.js";
import { saveCategory, saveForum } from "../src/forum/content.js";
import { Browser, solvePow, testCtx } from "./helpers.js";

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

  it("logs in with a phpBB bcrypt hash and upgrades it", async () => {
    const { ctx, app } = setup();
    const bcrypt = (await import("bcryptjs")).default;
    // phpBB hashed what its request layer made of the input: htmlspecialchars, so & became &amp;
    const stored = bcrypt.hashSync("old&amp;pass99", 4).replace(/^\$2b\$/, "$$2y$$");
    ctx.db.run(
      "INSERT INTO users (username, email, email_verified, password_hash, created_at, trusted) VALUES ('Old', 'old@example.com', 1, ?, 1, 1)",
      `bcrypt$${stored}`,
    );
    const b = new Browser(app);
    await login(b, "old@example.com", "old&pass99");
    expect(getUserByName(ctx, "Old")!.password_hash!.startsWith("scrypt$")).toBe(true);
  });

  it("redirects old phpBB URLs", async () => {
    const { ctx, app, admin, forumId } = setup();
    const { createTopic, createReply } = await import("../src/forum/content.js");
    const { topic } = createTopic(ctx, admin, "cli", { forumId, subject: "Old topic", body: "x" });
    const replies = Array.from({ length: 30 }, (_, i) => createReply(ctx, admin, "cli", { topicId: topic.id, body: `reply ${i}` }));
    const b = new Browser(app);
    expect((await b.get(`/viewtopic.php?f=${forumId}&t=${topic.id}`)).location).toBe(`/topic/${topic.id}/old-topic`);
    // ?start= counts posts; the 27th post (offset 26) is on mcpBB's second page of 25
    expect((await b.get(`/viewtopic.php?t=${topic.id}&start=26`)).location).toBe(`/topic/${topic.id}/old-topic?page=2#p${replies[25].id}`);
    expect((await b.get(`/viewtopic.php?p=${replies[0].id}#p${replies[0].id}`)).location).toBe(`/topic/${topic.id}/old-topic#p${replies[0].id}`);
    expect((await b.get(`/viewforum.php?f=${forumId}&start=0`)).location).toBe(`/forum/${forumId}/engines`);
    expect((await b.get(`/memberlist.php?mode=viewprofile&u=${admin.id}`)).location).toBe(`/user/${admin.id}`);
    expect((await b.get(`/posting.php?mode=quote&p=${replies[1].id}`)).location).toBe(`/topic/${topic.id}/reply?quote=${replies[1].id}`);
    expect((await b.get(`/feed.php?t=${topic.id}`)).location).toBe(`/topic/${topic.id}/feed.xml`);
    expect((await b.get(`/app.php/feed/forum/${forumId}`)).location).toBe(`/forum/${forumId}/feed.xml`);
    expect((await b.get("/ucp.php?mode=sendpassword")).location).toBe("/reset");
    expect((await b.get("/search.php?search_id=unanswered")).location).toBe("/unanswered");
    expect((await b.get("/viewtopic.php?t=99999")).status).toBe(404);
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

describe("languages and translated board texts", () => {
  it("offers every interface language and keeps ?lang= links clean", async () => {
    const { app } = setup();
    const b = new Browser(app);
    const home = await b.get("/");
    for (const name of ["English", "Čeština", "Deutsch", "Español", "Français"]) expect(home.text).toContain(name);
    const r = await b.get("/recent?lang=de");
    expect(r.status).toBe(302);
    expect(r.location).toBe("/recent");
    expect(b.cookies.get("mcpbb_lang")).toBe("de");
    expect((await b.get("/recent")).text).toContain('lang="de"');
    expect((await b.get("/?lang=xx")).location).toBe("/");
  });

  it("shows forum names and board texts in the visitor's language, the original otherwise", async () => {
    const { ctx, app, admin, forumId } = setup();
    const b = new Browser(app);
    await login(b, "Alice", "alicepass1");
    const save = await b.submit("/admin/forums", "/admin/forums", {
      id: String(forumId), name: "Engines", category_id: "1", position: "0", description: "Engine design",
      "i18n.cs.name": "Motory", "i18n.cs.description": "Konstrukce motorů", "i18n.de.name": "",
    });
    expect(save.status).toBe(302);
    await b.submit("/admin", "/admin", { "board.title": "Test board", "board.title.cs": "Testovací fórum", "board.description": "About engines" });
    const cs = new Browser(app);
    await cs.get("/lang/cs?next=/");
    const home = await cs.get("/");
    expect(home.text).toContain("Motory");
    expect(home.text).toContain("Konstrukce motorů");
    expect(home.text).toContain("Testovací fórum");
    const de = new Browser(app);
    await de.get("/lang/de?next=/");
    const deHome = await de.get("/");
    expect(deHome.text).toContain("Engines");
    expect(deHome.text).toContain("Test board");
    // a later save without the Czech fields does not drop the Czech translation
    saveForum(ctx, admin, { id: forumId, categoryId: 1, name: "Engines", description: "Engine design", i18n: { cs: { name: "Motory" } } });
    expect((await cs.get("/")).text).toContain("Motory");
  });
});

describe("spam protection", () => {
  it("needs the browser check to register and accepts each challenge once", async () => {
    const { ctx, app } = setup();
    const b = new Browser(app);
    const noPow = await b.submit("/register", "/register", { username: "Bot1", email: "bot1@example.com", password: "botpass123", password2: "botpass123", _pow: "" });
    expect(noPow.text).toContain("browser check");
    expect(getUserByName(ctx, "Bot1")).toBeFalsy();
    const page = await b.get("/register");
    const challenge = page.text.match(/name="_powc" value="([^"]+)"/)![1];
    const nonce = solvePow(challenge, 17);
    const fields = { password: "botpass123", password2: "botpass123", _powc: challenge, _pow: nonce };
    expect((await b.submit("/register", "/register", { ...fields, username: "Carol", email: "carol@example.com" })).status).toBe(200);
    expect(getUserByName(ctx, "Carol")).toBeTruthy();
    const again = await b.submit("/register", "/register", { ...fields, username: "Carol2", email: "carol2@example.com" });
    expect(getUserByName(ctx, "Carol2")).toBeFalsy();
    expect(again.text).toContain("looks automated");
  });

  it("refuses throwaway mailboxes", async () => {
    const { ctx, app } = setup();
    const b = new Browser(app);
    const r = await b.submit("/register", "/register", { username: "Dave", email: "dave@mailinator.com", password: "davepass12", password2: "davepass12" });
    expect(r.text).toContain("permanent e-mail address");
    ctx.settings.set("registration.blocked_domains", "spam.example");
    await b.submit("/register", "/register", { username: "Dave", email: "dave@mx.spam.example", password: "davepass12", password2: "davepass12" });
    expect(getUserByName(ctx, "Dave")).toBeFalsy();
  });

  it("holds spam from new members without mailing moderators, and a moderator can purge it", async () => {
    const { ctx, app, forumId } = setup();
    ctx.settings.set("moderation.premoderate_posts", "0");
    ctx.settings.set("moderation.notify", "mods@example.com");
    createUser(ctx, { username: "Spammer", email: "s@example.com", password: "spampass12", emailVerified: true });
    createUser(ctx, { username: "Honest", email: "h@example.com", password: "honestpass1", emailVerified: true });
    const s = new Browser(app);
    await login(s, "Spammer", "spampass12");
    await s.submit(`/forum/${forumId}/new`, `/forum/${forumId}/new`, {
      subject: "Best casino bonus", body: "Visit [cheap viagra online](https://pills-shop.xyz/buy) and [casino](https://bet-now.top) today!",
    });
    const held = ctx.db.get<{ status: string; spam_reasons: string }>("SELECT status, spam_reasons FROM posts WHERE body LIKE '%pills-shop%'")!;
    expect(held.status).toBe("pending");
    expect(JSON.parse(held.spam_reasons)[0]).toMatch(/^score \d+/);
    expect(ctx.db.value<number>("SELECT COUNT(*) FROM mail_outbox WHERE to_addr = 'mods@example.com'")).toBe(0);
    // an ordinary post by a new member goes straight through when premoderation is off
    const h = new Browser(app);
    await login(h, "Honest", "honestpass1");
    await h.submit(`/forum/${forumId}/new`, `/forum/${forumId}/new`, { subject: "Mesh size", body: "Which element size do you use for a 2 m beam?" });
    expect(ctx.db.value<string>("SELECT status FROM posts WHERE body LIKE '%element size%'")).toBe("visible");
    // the moderator sees it apart from the queue and purges it
    const m = new Browser(app);
    await login(m, "Alice", "alicepass1");
    const page = await m.get("/moderation");
    expect(page.text).toContain("Held by the spam filter");
    expect(page.text).toContain("pills-shop.xyz");
    expect((await m.submit("/moderation", "/moderation/caught/purge", {})).status).toBe(302);
    expect(ctx.db.value<string>("SELECT status FROM posts WHERE body LIKE '%pills-shop%'")).toBe("spam");
    expect(getUserByName(ctx, "Spammer")!.status).toBe("banned");
  });

  it("never holds trusted members", async () => {
    const { ctx, app, forumId } = setup();
    const vet = createUser(ctx, { username: "Veteran", email: "v@example.com", password: "vetpass123", emailVerified: true });
    ctx.db.run("UPDATE users SET trusted = 1 WHERE id = ?", vet.id);
    const v = new Browser(app);
    await login(v, "Veteran", "vetpass123");
    await v.submit(`/forum/${forumId}/new`, `/forum/${forumId}/new`, { subject: "Casino of links", body: "See [casino](https://bet-now.top) and https://pills-shop.xyz" });
    expect(ctx.db.value<string>("SELECT status FROM posts WHERE body LIKE '%bet-now%'")).toBe("visible");
  });
});


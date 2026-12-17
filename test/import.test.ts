import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/db/index.js";
import { fixMojibake, importForum } from "../src/cli/import/index.js";
import { phpbbToBbcode } from "../src/cli/import/phpbb.js";
import { phpass, phpbbHash, verifyPassword, verifyPasswordAsync } from "../src/lib/password.js";

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

describe("fixMojibake", () => {
  it("repairs UTF-8 read as cp1252/latin1", () => {
    expect(fixMojibake("Iâ€™ve")).toBe("I’ve");
    expect(fixMojibake("JiÅ™Ã­")).toBe("Jiří");
    expect(fixMojibake("Ïƒ-Îµ diagram, 45Â°")).toBe("σ-ε diagram, 45°");
  });
  it("leaves correct text alone", () => {
    for (const s of ["Jiří Novák", "café au lait", "a lone Â at the end Â", "plain ascii", "naïve"]) {
      expect(fixMojibake(s)).toBe(s);
    }
  });
});

describe("PunBB 1.4 import", async () => {
  const db = openDb(":memory:");
  const report = await importForum(db, { source: fixture("punbb14.sql"), skipInactiveDays: 365 });

  it("detects flavor and prefix", () => {
    expect(report.flavor).toBe("punbb");
    expect(report.version).toBe("1.4.4");
    expect(report.prefix).toBe("pun_");
  });

  it("imports settings from the board config", () => {
    const s = Object.fromEntries(db.all<{ key: string; value: string }>("SELECT key, value FROM settings").map((r) => [r.key, r.value]));
    expect(s["board.title"]).toBe("Test Board");
    expect(s["board.description"]).toBe("Desc & more");
    expect(s["board.announcement"]).toBe("Hello all");
    expect(s["registration.open"]).toBe("1");
  });

  it("skips redirect forums and keeps private ones private", () => {
    expect(db.all("SELECT id, name, slug, category_id, access FROM forums ORDER BY id")).toEqual([
      { id: 1, name: "Support", slug: "support", category_id: 1, access: "public" },
      { id: 3, name: "Staff only", slug: "staff-only", category_id: 1, access: "groups" },
    ]);
    expect(report.forums.skipped).toEqual({ "redirect forum": 1 });
    // only the custom group "Beta testers" may read it besides admins and moderators
    expect(db.all("SELECT g.id, g.name FROM groups g JOIN forum_groups f ON f.group_id = g.id WHERE f.forum_id = 3")).toEqual([{ id: 5, name: "Beta testers" }]);
    expect(db.all("SELECT user_id FROM group_members WHERE group_id = 5")).toEqual([{ user_id: 10 }]);
    expect(report.warnings.join(" ")).toMatch(/1 forums are private/);
  });

  it("makes the forum's listed moderators its moderators, and imports signatures and private messages", () => {
    expect(db.all("SELECT forum_id, user_id FROM forum_moderators")).toEqual([{ forum_id: 1, user_id: 3 }]);
    expect(db.get("SELECT signature, signature_html FROM users WHERE id = 3")).toEqual({ signature: "Thanks!", signature_html: "<p>Thanks!</p>\n" });
    expect(db.all("SELECT id, thread_id, sender_id, subject, body, sender_deleted FROM messages ORDER BY id")).toEqual([
      { id: 1, thread_id: 1, sender_id: 3, subject: "Hi bob", body: "**Hello** there", sender_deleted: 0 },
      { id: 2, thread_id: 2, sender_id: 4, subject: "Re: Hi bob", body: "Hi", sender_deleted: 1 },
    ]);
    expect(db.all("SELECT message_id, user_id, read_at, deleted FROM message_recipients ORDER BY message_id")).toEqual([
      { message_id: 1, user_id: 4, read_at: 1300000700, deleted: 0 },
      { message_id: 2, user_id: 3, read_at: null, deleted: 0 },
    ]);
    expect(report.messages.skipped).toEqual({ draft: 1 });
    expect(report.warnings.join(" ")).toMatch(/profile pictures were not copied/);
  });

  it("maps users, roles and statuses", () => {
    const users = Object.fromEntries(db.all<any>("SELECT * FROM users").map((u) => [u.id, u]));
    expect(Object.keys(users).map(Number).sort((a, b) => a - b)).toEqual([2, 3, 4, 5, 8, 9, 10]);
    expect(users[2].role).toBe("admin"); // never skipped although it has no posts
    expect(users[4].role).toBe("moderator");
    expect(users[3].role).toBe("member");
    expect(users[3].title).toBe("Senior engineer");
    expect(users[2].title).toBeNull(); // same as the group title
    expect(users[3].locale).toBe("cs");
    expect(users[3].notify_replies).toBe(1);
    expect(users[4].notify_replies).toBe(0);
    expect(users[3].email_verified).toBe(1);
    expect(users[3].admin_note).toBe("ok");
    expect(users[9].status).toBe("banned"); // username ban
    expect(users[5].status).toBe("banned"); // email domain ban spam.example
    expect(users[10].username).toBe("Jiří");
    expect(users[8].username).toBe("Alice-8"); // case-insensitive duplicate of alice
    expect(users[8].email).toBeNull(); // duplicate email goes to the more active account
    expect(report.users.skipped).toEqual({
      "guest account": 1,
      "never activated": 1,
      "no posts, registered over 365 days ago": 1,
    });
  });

  it("keeps legacy password hashes usable", () => {
    const hash = (id: number) => db.value<string>("SELECT password_hash FROM users WHERE id = ?", id);
    expect(verifyPassword("secret", hash(3))).toEqual({ ok: true, rehash: true });
    expect(verifyPassword("wrong", hash(3)).ok).toBe(false);
    expect(verifyPassword("bobpass", hash(4)).ok).toBe(true);
    expect(verifyPassword("password", hash(2)).ok).toBe(true); // unsalted sha1
    expect(verifyPassword("oldpass", hash(5)).ok).toBe(true); // md5
  });

  it("imports topics and posts with their original IDs", () => {
    expect(db.all("SELECT id FROM topics ORDER BY id").map((r: any) => r.id)).toEqual([10, 12, 13, 14]);
    expect(report.topics.skipped).toEqual({ "redirect left after a move": 1 });
    const t = db.get<any>("SELECT * FROM topics WHERE id = 10")!;
    expect(t).toMatchObject({
      subject: "Mesh error in I’ve model", slug: "mesh-error-in-i-ve-model", user_id: 3, author_name: "alice",
      first_post_id: 100, last_post_id: 102, num_replies: 2, num_views: 42, sticky: 1, closed: 0, last_poster: "spammer",
    });
    expect(db.get<any>("SELECT closed, user_id FROM topics WHERE id = 13")).toEqual({ closed: 1, user_id: null });
    expect(db.all("SELECT id FROM posts ORDER BY id").map((r: any) => r.id)).toEqual([100, 101, 102, 103, 104, 105, 106]);
  });

  it("converts BBCode and fixes mojibake in posts", () => {
    const p100 = db.get<any>("SELECT * FROM posts WHERE id = 100")!;
    expect(p100.body).toBe("Hi,\nI’ve got a **mesh** error; see [this paper](https://doi.org/10.1000/x).\nIt's \"odd\" \\\\ really.");
    expect(p100.html).toContain("<strong>mesh</strong>");
    expect(p100).toMatchObject({ via: "import", status: "visible", edited_by: "alice", edited_at: 1300000050, ip: null });
    const p101 = db.get<any>("SELECT body FROM posts WHERE id = 101")!;
    expect(p101.body).toBe("> **alice wrote:**\n>\n> mesh error\n\nTry this:\n\n```\nx = 1; -- not a comment\n```\n\n- one\n- two");
    expect(db.get<any>("SELECT user_id, author_name FROM posts WHERE id = 103")).toEqual({ user_id: null, author_name: "GuestName" });
  });

  it("recounts counters", () => {
    expect(db.get<any>("SELECT num_topics, num_posts, last_post_id FROM forums WHERE id = 1")).toEqual({ num_topics: 3, num_posts: 6, last_post_id: 106 });
    expect(db.get<any>("SELECT num_posts, trusted FROM users WHERE id = 3")).toEqual({ num_posts: 1, trusted: 1 });
    expect(db.get<any>("SELECT num_posts, trusted FROM users WHERE id = 2")).toEqual({ num_posts: 0, trusted: 0 });
  });

  it("fills the search index", () => {
    const hits = db.all<{ rowid: number }>("SELECT rowid FROM posts_fts WHERE posts_fts MATCH ? ORDER BY rowid", "mesh");
    expect(hits.map((h) => h.rowid)).toEqual([100, 101]);
    expect(db.value("SELECT subject FROM posts_fts WHERE rowid = 101")).toBe("");
    expect(db.value("SELECT subject FROM posts_fts WHERE rowid = 100")).toBe("Mesh error in I’ve model");
  });

  it("imports subscriptions, bans and reports", () => {
    expect(db.all("SELECT user_id, topic_id FROM subscriptions ORDER BY user_id")).toEqual([{ user_id: 3, topic_id: 10 }, { user_id: 4, topic_id: 10 }]);
    expect(db.all("SELECT user_id, forum_id FROM forum_subscriptions ORDER BY forum_id")).toEqual([{ user_id: 3, forum_id: 1 }, { user_id: 3, forum_id: 3 }]);
    expect(db.all("SELECT kind, value FROM bans ORDER BY id")).toEqual([
      { kind: "username", value: "bannedguy" }, { kind: "ip", value: "1.2.3.4" }, { kind: "ip", value: "5.6.7.8" }, { kind: "email", value: "spam.example" },
    ]);
    expect(report.bans.skipped).toEqual({ expired: 1 });
    expect(db.all("SELECT id, post_id, user_id, reason, resolved_at, resolved_by FROM reports")).toEqual([
      { id: 1, post_id: 102, user_id: 3, reason: "spam link", resolved_at: 1300000500, resolved_by: 2 },
    ]);
    expect(report.reports.skipped).toEqual({ "spam in the report text": 1, "post not imported": 1 });
  });

  it("collects profile signals and runs the spam audit", () => {
    expect(report.userSignals.get(5)?.length).toBeGreaterThan(0);
    const cands = db.all<{ kind: string; target_id: number }>("SELECT kind, target_id FROM spam_candidates ORDER BY kind, target_id");
    expect(cands).toContainEqual({ kind: "post", target_id: 102 });
    expect(cands).toContainEqual({ kind: "post", target_id: 105 });
    expect(cands).toContainEqual({ kind: "user", target_id: 5 });
    expect(cands.find((c) => c.kind === "user" && c.target_id === 3)).toBeUndefined();
  });

  it("refuses to import over existing posts unless replace is set", async () => {
    await expect(importForum(db, { source: fixture("punbb14.sql") })).rejects.toThrow(/already has 7 posts/);
    const again = await importForum(db, { source: fixture("punbb14.sql"), replace: true, exclude: { users: [5], posts: [106] }, audit: false });
    expect(again.users.skipped["excluded as spam"]).toBe(1);
    expect(again.topics.skipped["excluded as spam"]).toBe(1); // topic 14 was started by user 5
    expect(db.all("SELECT id FROM posts ORDER BY id").map((r: any) => r.id)).toEqual([100, 101, 103, 104]);
    expect(db.value("SELECT COUNT(*) FROM users WHERE id = 5")).toBe(0);
  });
});

describe("FluxBB 1.5 import", async () => {
  const db = openDb(":memory:");
  const report = await importForum(db, { source: fixture("fluxbb15.sql") });

  it("detects FluxBB without a table prefix", () => {
    expect(report).toMatchObject({ flavor: "fluxbb", version: "1.5.10", prefix: "" });
  });

  it("maps FluxBB groups and hashes", () => {
    expect(db.all("SELECT id, username, role FROM users ORDER BY id")).toEqual([
      { id: 2, username: "root", role: "admin" }, { id: 3, username: "mod", role: "moderator" }, { id: 4, username: "carol", role: "member" },
    ]);
    expect(verifyPassword("fluxpass", db.value("SELECT password_hash FROM users WHERE id = 4")).ok).toBe(true);
  });

  it("imports content, topic_subscriptions and locked forums", () => {
    expect(db.get("SELECT id, category_id, locked, num_topics, num_posts FROM forums")).toEqual({ id: 7, category_id: 5, locked: 1, num_topics: 1, num_posts: 2 });
    expect(db.value("SELECT body FROM posts WHERE id = 21")).toBe("Thanks, see [the rules](/topic/20).");
    expect(db.value("SELECT subject FROM topics WHERE id = 20")).toBe("Welcome & rules");
    expect(db.all("SELECT * FROM subscriptions")).toEqual([{ user_id: 4, topic_id: 20 }]);
    expect(db.all("SELECT * FROM forum_subscriptions")).toEqual([{ user_id: 4, forum_id: 7 }]);
    const s = Object.fromEntries(db.all<{ key: string; value: string }>("SELECT key, value FROM settings").map((r) => [r.key, r.value]));
    expect(s["board.announcement"]).toBeUndefined();
    expect(s["registration.open"]).toBe("0");
  });
});

describe("phpBB 3.3 import", async () => {
  const db = openDb(":memory:");
  // the old board's directory: files/ (attachments) and images/avatars/
  const board = mkdtempSync(join(tmpdir(), "phpbb-board-"));
  const files = join(board, "files");
  const uploads = mkdtempSync(join(tmpdir(), "mcpbb-uploads-"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  mkdirSync(files);
  mkdirSync(join(board, "images/avatars/upload"), { recursive: true });
  mkdirSync(join(board, "images/avatars/gallery/cats"), { recursive: true });
  writeFileSync(join(files, "3_aaaa"), png);
  writeFileSync(join(files, "3_cccc"), png);
  writeFileSync(join(files, "4_eeee"), Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0xff, 0x00]));
  writeFileSync(join(board, "images/avatars/upload/abc_3.png"), png);
  writeFileSync(join(board, "images/avatars/gallery/cats/cat.gif"), gif);
  const report = await importForum(db, { source: fixture("phpbb33.sql"), skipInactiveDays: 365, boardDir: board, uploadsDir: uploads });

  it("detects phpBB and its version", () => {
    expect(report).toMatchObject({ flavor: "phpbb", version: "3.3.11", prefix: "phpbb_" });
  });

  it("imports settings, including the Board Announcements extension", () => {
    const s = Object.fromEntries(db.all<{ key: string; value: string }>("SELECT key, value FROM settings").map((r) => [r.key, r.value]));
    expect(s).toMatchObject({ "board.title": "Test & Board", "board.description": "A <test> board", "board.announcement": "Hello all", "registration.open": "0" });
  });

  it("turns categories, subforums, permissions and locks into mcpBB forums", () => {
    expect(db.all("SELECT id, name FROM categories")).toEqual([{ id: 1, name: "General" }]);
    expect(db.all("SELECT id, category_id, parent_id, name, slug, description, locked, access FROM forums ORDER BY position")).toEqual([
      { id: 2, category_id: 1, parent_id: null, name: "Support", slug: "support", description: "Ask & answer", locked: 0, access: "public" },
      { id: 3, category_id: 1, parent_id: 2, name: "Meshing", slug: "meshing", description: "Mesh questions", locked: 0, access: "public" },
      // 5: guests have no permission, registered members may read and post
      { id: 5, category_id: 1, parent_id: null, name: "Staff", slug: "staff", description: "", locked: 0, access: "members" },
      { id: 6, category_id: 1, parent_id: null, name: "Archive", slug: "archive", description: "", locked: 1, access: "public" }, // forum_status locked
      { id: 7, category_id: 1, parent_id: null, name: "Announcements", slug: "announcements", description: "", locked: 1, access: "public" }, // members may only read
      { id: 8, category_id: null, parent_id: null, name: "Off topic", slug: "off-topic", description: "", locked: 0, access: "public" },
      // 9: f_read NEVER for guests, only the group "Beta testers" and Alice on her own
      { id: 9, category_id: null, parent_id: null, name: "Hidden", slug: "hidden", description: "", locked: 0, access: "groups" },
    ]);
    expect(report.forums.skipped).toEqual({ "link forum": 1 });
    expect(report.warnings.join(" ")).toMatch(/2 forums are private/);
  });

  it("brings the groups that open private forums, and forum moderators", () => {
    expect(db.all("SELECT id, name FROM groups ORDER BY id")).toEqual([{ id: 7, name: "Beta testers" }, { id: 8, name: "Hidden (readers)" }]);
    expect(db.all("SELECT group_id, user_id FROM group_members ORDER BY group_id")).toEqual([{ group_id: 7, user_id: 10 }, { group_id: 8, user_id: 11 }]);
    expect(db.all("SELECT forum_id, group_id FROM forum_groups ORDER BY group_id")).toEqual([{ forum_id: 9, group_id: 7 }, { forum_id: 9, group_id: 8 }]);
    expect(db.all("SELECT forum_id, user_id FROM forum_moderators")).toEqual([{ forum_id: 2, user_id: 3 }]);
  });

  it("imports signatures, avatars from the board directory, polls and private messages", () => {
    expect(db.value("SELECT signature FROM users WHERE id = 3")).toBe("Thanks!");
    expect(report.signatures.imported).toBe(2);
    const avatar = (id: number) => db.value<string>("SELECT avatar FROM users WHERE id = ?", id);
    expect(readFileSync(join(uploads, "avatars", avatar(3)!))).toEqual(png);
    expect(readFileSync(join(uploads, "avatars", avatar(4)!))).toEqual(gif);
    expect(avatar(2)).toBeNull();
    expect(report.avatars).toEqual({ imported: 2, skipped: { "remote or Gravatar picture": 1 } });

    expect(db.get("SELECT question, max_choices, ends_at, allow_change FROM polls WHERE topic_id = 10")).toEqual({ question: "Which mesher & why?", max_choices: 1, ends_at: null, allow_change: 1 });
    expect(db.all("SELECT text, votes FROM poll_options WHERE topic_id = 10 ORDER BY position")).toEqual([{ text: "Gmsh", votes: 2 }, { text: "Netgen & co", votes: 1 }]);
    expect(db.all("SELECT o.text, v.user_id FROM poll_votes v JOIN poll_options o ON o.id = v.option_id ORDER BY v.user_id")).toEqual([
      { text: "Gmsh", user_id: 3 }, { text: "Netgen & co", user_id: 4 }, // the guest's vote stays only in the count
    ]);

    expect(db.all("SELECT id, thread_id, sender_id, subject, body, sender_deleted FROM messages ORDER BY id")).toEqual([
      { id: 7, thread_id: 7, sender_id: 3, subject: "Hello & welcome", body: "**Hi** bob", sender_deleted: 0 },
      { id: 8, thread_id: 7, sender_id: 4, subject: "Re: Hello & welcome", body: "Thanks!", sender_deleted: 1 },
    ]);
    expect(db.all("SELECT message_id, user_id, read_at, deleted FROM message_recipients ORDER BY message_id")).toEqual([
      { message_id: 7, user_id: 4, read_at: 1500001000, deleted: 0 },
      { message_id: 8, user_id: 3, read_at: null, deleted: 0 },
    ]);
    expect(report.messages.skipped).toEqual({ "deleted by everyone or nobody imported": 1 });
  });

  it("maps users, groups, ranks and statuses", () => {
    const users = Object.fromEntries(db.all<any>("SELECT * FROM users").map((u) => [u.id, u]));
    expect(Object.keys(users).map(Number)).toEqual([2, 3, 4, 5, 8, 9, 10, 11]);
    expect(users[2]).toMatchObject({ role: "admin", title: null }); // founder; "Site Admin" is the group's rank
    expect(users[3]).toMatchObject({ role: "member", title: "Mesh & guru", locale: "cs", notify_replies: 1, imported_from: "phpbb-3.3.11" });
    expect(users[4]).toMatchObject({ role: "moderator", locale: "en", notify_replies: 0 });
    expect(users[5].status).toBe("banned"); // *@spam.example
    expect(users[8].status).toBe("banned"); // deactivated by an admin
    expect(users[9].status).toBe("banned"); // banned by user id
    expect(users[10]).toMatchObject({ username: "Jiří & co", email: null }); // the address belongs to alice
    expect(users[11]).toMatchObject({ username: "Alice-11", role: "member", password_hash: null }); // admin membership still pending
    expect(report.users.skipped).toEqual({ "guest or bot account": 2, "never activated": 1, "no posts, registered over 365 days ago": 1 });
    expect(report.warnings.join(" ")).toMatch(/1 accounts have a password hash mcpBB cannot check/);
  });

  it("keeps phpBB password hashes usable", async () => {
    const hash = (id: number) => db.value<string>("SELECT password_hash FROM users WHERE id = ?", id);
    expect(verifyPassword("adminpass", hash(2))).toEqual({ ok: true, rehash: true }); // bcrypt $2y$
    expect(verifyPassword("se\"cret", hash(3)).ok).toBe(true); // hashed as se&quot;cret
    expect(await verifyPasswordAsync("se\"cret", hash(3))).toEqual({ ok: true, rehash: true });
    expect(verifyPassword("secret", hash(3)).ok).toBe(false);
    expect(verifyPassword("bobpass", hash(4)).ok).toBe(true); // phpass $H$
    expect(verifyPassword("bobpas", hash(4)).ok).toBe(false);
    expect(verifyPassword("oldpass", hash(5)).ok).toBe(true); // phpBB2 md5
  });

  it("imports topics and posts with their original IDs, unapproved ones waiting and soft-deleted ones deleted", () => {
    expect(db.all("SELECT id, forum_id, subject, user_id, author_name, closed, sticky, num_replies, num_views, status FROM topics ORDER BY id")).toEqual([
      { id: 10, forum_id: 2, subject: 'Mesh error in "model"', user_id: 3, author_name: "alice", closed: 0, sticky: 1, num_replies: 2, num_views: 42, status: "visible" },
      { id: 11, forum_id: 3, subject: "Old & legacy", user_id: 3, author_name: "alice", closed: 1, sticky: 0, num_replies: 1, num_views: 5, status: "visible" },
      { id: 13, forum_id: 5, subject: "Staff talk", user_id: 3, author_name: "alice", closed: 0, sticky: 0, num_replies: 0, num_views: 0, status: "visible" },
      { id: 14, forum_id: 2, subject: "Waiting for approval", user_id: 5, author_name: "spammer", closed: 0, sticky: 0, num_replies: 0, num_views: 0, status: "pending" },
      { id: 15, forum_id: 7, subject: "Rules", user_id: 2, author_name: "admin", closed: 0, sticky: 1, num_replies: 0, num_views: 3, status: "visible" },
    ]);
    expect(report.topics.skipped).toEqual({ "redirect left after a move": 1 });
    expect(db.all("SELECT id, status FROM posts WHERE status <> 'visible' ORDER BY id")).toEqual([{ id: 103, status: "deleted" }, { id: 140, status: "pending" }]);
    expect(db.all("SELECT id FROM posts ORDER BY id").map((r: any) => r.id)).toEqual([100, 101, 102, 103, 110, 111, 130, 140, 150]);
    expect(db.value("SELECT first_post_id FROM topics WHERE id = 14")).toBe(140);
    expect(db.all("SELECT rowid FROM posts_fts WHERE rowid IN (103, 140)")).toEqual([]);
    expect(report.posts.skipped).toEqual({});
    expect(report.warnings.join(" ")).toMatch(/1 unapproved posts \(1 of them new topics\) wait in the moderation queue/);
  });

  it("converts s9e XML posts (phpBB 3.2+)", () => {
    expect(db.value("SELECT body FROM posts WHERE id = 100")).toBe("Hi,\nI've got a **mesh** error; see [this paper](https://doi.org/10.1000/x) :)\nplot.png");
    expect(db.value("SELECT body FROM posts WHERE id = 101")).toBe(
      "> **alice wrote:**\n>\n> mesh error\n\nTry this:\n\n```\nx = 1; -- <not> a comment\n```\n\n- one\n- two",
    );
  });

  it("converts bbcode_uid posts (phpBB 3.0/3.1)", () => {
    const p = db.get<any>("SELECT * FROM posts WHERE id = 110")!;
    expect(p.body).toBe(
      "**Bold** & text :)\n\n> **bob wrote:**\n>\n> old words\n\nSee <http://www.example.com/a?b=1&c=2> or x@example.org\n\n```\na:b [b]x[/b]\n```\n\n1. first\n2. second",
    );
    expect(p).toMatchObject({ edited_by: "bob", edited_at: 1400001000 });
    expect(db.get<any>("SELECT user_id, author_name, body FROM posts WHERE id = 111")).toEqual({ user_id: null, author_name: "Visitor", body: "Thanks \\<3 <http://www.example.net>" });
  });

  it("copies attachments of imported posts", () => {
    expect(db.all("SELECT post_id, user_id, filename, stored_name, mime, size, is_image, downloads FROM attachments ORDER BY id")).toEqual([
      { post_id: 100, user_id: 3, filename: "plot.png", stored_name: "phpbb/1.png", mime: "image/png", size: png.length, is_image: 1, downloads: 7 },
      { post_id: 130, user_id: 3, filename: "secret.png", stored_name: "phpbb/3.png", mime: "image/png", size: png.length, is_image: 1, downloads: 0 },
    ]);
    expect(readFileSync(join(uploads, "phpbb/1.png"))).toEqual(png);
    expect(report.attachments.skipped).toEqual({
      "never attached to a post": 1, "file missing": 1, "file type not allowed": 1, "private message": 1,
    });
  });

  it("imports subscriptions, bans and reports", () => {
    expect(db.all("SELECT user_id, topic_id FROM subscriptions ORDER BY user_id, topic_id")).toEqual([{ user_id: 3, topic_id: 10 }, { user_id: 3, topic_id: 13 }, { user_id: 4, topic_id: 10 }]);
    expect(db.all("SELECT user_id, forum_id FROM forum_subscriptions")).toEqual([{ user_id: 3, forum_id: 2 }]);
    expect(db.all("SELECT kind, value, reason FROM bans ORDER BY id")).toEqual([
      { kind: "username", value: "bannedguy", reason: "Troll & worse" },
      { kind: "email", value: "spam.example", reason: null },
      { kind: "ip", value: "10.0.0.", reason: null },
    ]);
    expect(report.bans.skipped).toEqual({ expired: 1, "exception (never-ban entry)": 1, "wildcard pattern mcpBB cannot express": 1 });
    expect(db.all("SELECT id, post_id, user_id, reason, resolved_at FROM reports")).toEqual([
      { id: 1, post_id: 102, user_id: 3, reason: "spam: spam link", resolved_at: 1500000500 },
    ]);
    expect(report.reports.skipped).toEqual({ "spam in the report text": 1, "private message": 1 });
  });

  it("runs the spam audit with phpBB profile signals", () => {
    expect(report.userSignals.get(5)?.length).toBeGreaterThan(0);
    const cands = db.all<{ kind: string; target_id: number }>("SELECT kind, target_id FROM spam_candidates");
    expect(cands).toContainEqual({ kind: "user", target_id: 5 });
    expect(cands).toContainEqual({ kind: "post", target_id: 102 });
  });
});

describe("phpBB 3.0 import", async () => {
  const db = openDb(":memory:");
  const report = await importForum(db, { source: fixture("phpbb30.sql") });

  it("finds a custom table prefix and works without permission tables", () => {
    expect(report).toMatchObject({ flavor: "phpbb", version: "3.0.14", prefix: "forum_" });
    expect(db.all("SELECT id, category_id, name FROM forums")).toEqual([{ id: 2, category_id: 1, name: "Talk" }]);
  });

  it("uses post_approved / topic_approved and puts global announcements into the first forum", () => {
    expect(db.all("SELECT id, forum_id, sticky, status FROM topics ORDER BY id")).toEqual([
      { id: 20, forum_id: 2, sticky: 0, status: "visible" },
      { id: 21, forum_id: 2, sticky: 2, status: "visible" }, // announced in every forum
      { id: 22, forum_id: 2, sticky: 0, status: "pending" },
    ]);
    expect(report.topics.skipped).toEqual({});
    expect(db.all("SELECT id, status FROM posts ORDER BY id")).toEqual([
      { id: 200, status: "visible" }, { id: 201, status: "visible" }, { id: 202, status: "visible" }, { id: 203, status: "pending" }, { id: 204, status: "pending" },
    ]);
    expect(report.warnings.join(" ")).toMatch(/1 global announcements of phpBB 3.0 were put into forum 2/);
  });

  it("decodes 3.0 BBCode arguments and phpass hashes", () => {
    expect(db.value("SELECT body FROM posts WHERE id = 200")).toBe("See [our site](http://example.org/) and\n\n- a");
    expect(verifyPassword("carolpass", db.value("SELECT password_hash FROM users WHERE id = 2")).ok).toBe(true);
    expect(db.get("SELECT role, notify_replies FROM users WHERE id = 2")).toEqual({ role: "admin", notify_replies: 1 });
  });
});

describe("phpBB text and hashes", () => {
  it("unparses s9e XML and strips bbcode_uid markup", () => {
    expect(phpbbToBbcode('<r><QUOTE author="a b"><s>[quote=a b post_id=1 time=2 user_id=3]</s>x<e>[/quote]</e></QUOTE></r>')).toBe('[quote="a b"]x[/quote]');
    expect(phpbbToBbcode("<t>a<br/>b &amp; c</t>")).toBe("a\nb & c");
    expect(phpbbToBbcode("[color=#FF0000:zz9]red[/color:zz9] [size=150:zz9]big[/size:zz9]", "zz9")).toBe("[color=#FF0000]red[/color] [size=150]big[/size]");
    expect(phpbbToBbcode("&#91;not a tag&#93; &#x1F600;")).toBe("[not a tag] 😀");
  });

  it("checks phpass with the reference test vector", () => {
    expect(phpass("test12345", "$P$9IQRaTwmfeRo7ud9Fh4E2PdI0S3r.L0")).toBe("$P$9IQRaTwmfeRo7ud9Fh4E2PdI0S3r.L0");
  });

  it("recognizes phpBB hash formats", () => {
    expect(phpbbHash("$2y$10$" + "a".repeat(53))).toMatch(/^bcrypt\$\$2y\$/);
    expect(phpbbHash("$H$9abcdefghpEx2ZA.CnO3aputOB368t/")).toMatch(/^phpass\$/);
    expect(phpbbHash("$CP$65596aece8ead4b14c78d52f2b88ec37")).toBe("phpbbcp$$$65596aece8ead4b14c78d52f2b88ec37");
    expect(phpbbHash("$argon2id$v=19$m=65536,t=4,p=1$c2FsdA$aGFzaA")).toMatch(/^argon2\$/);
    expect(phpbbHash("$2y\\H$abc$def")).toBeNull();
    expect(phpbbHash("")).toBeNull();
  });
});

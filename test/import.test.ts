import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/db/index.js";
import { fixMojibake, importForum } from "../src/cli/import/punbb.js";
import { verifyPassword } from "../src/lib/password.js";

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

  it("skips redirect and private forums", () => {
    expect(db.all("SELECT id, name, slug, category_id FROM forums")).toEqual([{ id: 1, name: "Support", slug: "support", category_id: 1 }]);
    expect(report.forums.skipped).toEqual({ "redirect forum": 1, "not readable by guests": 1 });
    expect(report.warnings.join(" ")).toMatch(/Staff only/);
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
    expect(db.all("SELECT id FROM topics ORDER BY id").map((r: any) => r.id)).toEqual([10, 13, 14]);
    expect(report.topics.skipped).toEqual({ "redirect left after a move": 1, "forum not imported": 1 });
    const t = db.get<any>("SELECT * FROM topics WHERE id = 10")!;
    expect(t).toMatchObject({
      subject: "Mesh error in I’ve model", slug: "mesh-error-in-i-ve-model", user_id: 3, author_name: "alice",
      first_post_id: 100, last_post_id: 102, num_replies: 2, num_views: 42, sticky: 1, closed: 0, last_poster: "spammer",
    });
    expect(db.get<any>("SELECT closed, user_id FROM topics WHERE id = 13")).toEqual({ closed: 1, user_id: null });
    expect(db.all("SELECT id FROM posts ORDER BY id").map((r: any) => r.id)).toEqual([100, 101, 102, 103, 105, 106]);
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
    expect(db.all("SELECT user_id, forum_id FROM forum_subscriptions")).toEqual([{ user_id: 3, forum_id: 1 }]);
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
    await expect(importForum(db, { source: fixture("punbb14.sql") })).rejects.toThrow(/already has 6 posts/);
    const again = await importForum(db, { source: fixture("punbb14.sql"), replace: true, exclude: { users: [5], posts: [106] }, audit: false });
    expect(again.users.skipped["excluded as spam"]).toBe(1);
    expect(again.topics.skipped["excluded as spam"]).toBe(1); // topic 14 was started by user 5
    expect(db.all("SELECT id FROM posts ORDER BY id").map((r: any) => r.id)).toEqual([100, 101, 103]);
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

import { describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db/index.js";
import {
  applySpamDecisions, exportDecisions, extractLinks, isAllowedHost, profileSignals, scorePost, scoreUser, spamAudit, POST_THRESHOLD,
} from "../src/lib/spam.js";

describe("link extraction and allow list", () => {
  it("finds Markdown, autolinks and bare URLs", () => {
    const links = extractLinks("see [the paper](https://doi.org/1) and <https://shop.example/x> or www.spam.example/a.");
    expect(links.map((l) => l.host)).toEqual(["doi.org", "shop.example", "spam.example"]);
    expect(links[0].text).toBe("the paper");
  });

  it("allows scholarly, file sharing and academic hosts", () => {
    for (const h of ["doi.org", "www.researchgate.net", "drive.google.com", "books.google.gr", "fsv.cvut.cz", "mit.edu", "ox.ac.uk", "board.example"]) {
      expect(isAllowedHost(h, { allowDomains: ["board.example"] })).toBe(true);
    }
    expect(isAllowedHost("cheap-nike.example")).toBe(false);
  });
});

describe("scorePost", () => {
  it("does not flag ordinary technical posts", () => {
    const s = scorePost({ body: "My model fails with a VPN on; see [paper](https://doi.org/10.1/x) and <https://drive.google.com/f>.", authorPosts: 1 });
    expect(s.score).toBeLessThan(POST_THRESHOLD);
    expect(scorePost({ body: "Picture of the crack: <http://pics.example/1.jpg>", authorPosts: 40 }).score).toBeLessThan(POST_THRESHOLD);
    expect(scorePost({ body: "Error XXX appears on line 3", authorPosts: 3 }).score).toBe(0);
  });

  it("flags keyword links from new accounts", () => {
    const s = scorePost({ body: "Grouping is the easiest method. [vidmate](https://vidmate.bid/)", authorPosts: 1 });
    expect(s.score).toBeGreaterThanOrEqual(POST_THRESHOLD);
    expect(s.reasons.join(" ")).toMatch(/new account/);
    expect(s.reasons.join(" ")).toMatch(/cheap spam-prone/);
  });

  it("flags SEO anchors, spam phrases and fake quote attributions", () => {
    expect(scorePost({ body: "Nice [cheap nike outlet](http://shop.example/)", authorPosts: 30 }).reasons.join(" ")).toMatch(/SEO-style/);
    expect(scorePost({ body: "Best payday loans and online casino here", authorPosts: 30 }).score).toBeGreaterThanOrEqual(POST_THRESHOLD);
    const fake = scorePost({ body: "> **[john wrote:](https://shop.example/buy-vpn-account)**\n>\n> text", authorPosts: 10 });
    expect(fake.reasons).toContain("link hidden in a quote attribution");
    expect(fake.score).toBeGreaterThanOrEqual(POST_THRESHOLD);
  });

  it("never flags staff", () => {
    expect(scorePost({ body: "online casino [cheap nike](http://x.bid)", authorPosts: 1, authorRole: "admin" })).toEqual({ score: 0, reasons: [] });
  });

  it("caps at 100", () => {
    const s = scorePost({ body: "[viagra](http://a.bid) [casino](http://b.top) [loans](http://c.xyz) payday loans essay writing service", authorPosts: 0, reported: true, authorBanned: true });
    expect(s.score).toBe(100);
  });
});

describe("scoreUser and profile signals", () => {
  it("flags users whose every post is spam", () => {
    expect(scoreUser({ username: "x1", postCount: 2, postScores: [60, 45] }).score).toBeGreaterThanOrEqual(50);
    expect(scoreUser({ username: "x1", postCount: 5, postScores: [60, 0, 0, 0, 0] }).score).toBeLessThan(30);
  });

  it("flags commercial usernames and banned accounts that never posted", () => {
    expect(scoreUser({ username: "data recovery freeware 5", postCount: 0, postScores: [] }).score).toBeGreaterThanOrEqual(30);
    expect(scoreUser({ username: "Enlalahag", banned: true, postCount: 0, postScores: [] }).score).toBeGreaterThanOrEqual(30);
    expect(scoreUser({ username: "Bikip", banned: true, postCount: 7, postScores: [15, 15] }).score).toBeLessThan(30);
  });

  it("derives signals from signature and website", () => {
    const sig = profileSignals({ signature: "[url=http://www.hellonike.us/]Nike Outlet[/url]", url: null, postCount: 1 });
    expect(sig).toHaveLength(1);
    expect(scoreUser({ username: "quickme11", postCount: 1, postScores: [0], extra: sig }).score).toBeGreaterThanOrEqual(30);
    expect(profileSignals({ signature: "Regards, Jan", url: "http://www.university.example.edu/~jan", postCount: 1 })).toEqual([]);
    expect(profileSignals({ signature: "", url: "http://www.miamirealestate4you.com/", postCount: 9 })).toHaveLength(1);
  });
});

function seed(): Db {
  const db = openDb(":memory:");
  db.exec(`
    INSERT INTO forums (id, name, slug) VALUES (1, 'F', 'f');
    INSERT INTO users (id, username, email, created_at) VALUES (1, 'good', 'g@x.org', 1), (2, 'spammy', 'spam@x.org', 1), (3, 'other', 'o@x.org', 1);
    INSERT INTO topics (id, forum_id, subject, slug, user_id, author_name, created_at) VALUES (1, 1, 'Question', 'q', 1, 'good', 1), (2, 1, 'Buy', 'buy', 2, 'spammy', 2);
    INSERT INTO posts (id, topic_id, user_id, author_name, body, html, created_at) VALUES
      (1, 1, 1, 'good', 'How do I mesh this?', '', 1),
      (2, 1, 2, 'spammy', 'Great! [cheap vpn accounts](https://vpn.bid/)', '', 2),
      (3, 2, 2, 'spammy', '[online casino](https://casino.top/) best price', '', 3),
      (4, 2, 3, 'other', 'This is spam', '', 4),
      (5, 1, 3, 'other', 'Try a finer mesh', '', 5);
  `);
  for (const id of [1, 2, 3, 4, 5]) db.run("INSERT INTO posts_fts (rowid, subject, body) VALUES (?, '', 'x')", id);
  db.exec("UPDATE topics SET first_post_id = (SELECT MIN(id) FROM posts WHERE topic_id = topics.id)");
  return db;
}

describe("spamAudit and decisions", () => {
  it("stores candidates and keeps decisions across re-runs", () => {
    const db = seed();
    expect(spamAudit(db)).toEqual({ users: 1, posts: 2 });
    const rows = db.all<any>("SELECT kind, target_id, score, reasons FROM spam_candidates ORDER BY kind, target_id");
    expect(rows.map((r) => `${r.kind}:${r.target_id}`)).toEqual(["post:2", "post:3", "user:2"]);
    expect(JSON.parse(rows[0].reasons).length).toBeGreaterThan(0);

    db.run("UPDATE spam_candidates SET decision = 'ham' WHERE kind = 'post' AND target_id = 2");
    db.run("UPDATE posts SET body = 'edited, harmless' WHERE id = 2");
    spamAudit(db);
    // undecided and no longer suspicious → gone; decided → kept
    expect(db.get<any>("SELECT decision FROM spam_candidates WHERE kind = 'post' AND target_id = 2")?.decision).toBe("ham");
  });

  it("applies spam decisions: users with their posts, topics with their replies", () => {
    const db = seed();
    spamAudit(db);
    db.run("UPDATE spam_candidates SET decision = 'spam' WHERE kind = 'user' AND target_id = 2");
    expect(exportDecisions(db)).toEqual({ users: [2], posts: [] });
    const r = applySpamDecisions(db, "tester");
    expect(r).toEqual({ users: 1, posts: 3, topics: 1 });
    expect(db.all("SELECT id FROM posts ORDER BY id").map((x: any) => x.id)).toEqual([1, 5]);
    expect(db.all("SELECT id FROM topics").map((x: any) => x.id)).toEqual([1]);
    expect(db.value("SELECT COUNT(*) FROM posts_fts")).toBe(2);
    expect(db.get("SELECT num_topics, num_posts, last_post_id FROM forums WHERE id = 1")).toEqual({ num_topics: 1, num_posts: 2, last_post_id: 5 });
    expect(db.get("SELECT num_replies, last_post_id FROM topics WHERE id = 1")).toEqual({ num_replies: 1, last_post_id: 5 });
    expect(db.value("SELECT COUNT(*) FROM bans WHERE kind = 'email' AND value = 'spam@x.org'")).toBe(1);
    expect(db.all("SELECT action FROM audit_log ORDER BY id").map((x: any) => x.action)).toEqual(["spam.delete_topic", "spam.delete_post", "spam.delete_user"]);
  });
});

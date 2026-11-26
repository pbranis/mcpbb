/**
 * Import from PunBB 1.2 / 1.3 / 1.4 and FluxBB 1.4 / 1.5.
 *
 * Original IDs of categories, forums, topics, posts and users are kept, so
 * old URLs (viewtopic.php?id=…, ?pid=…) can be redirected one to one, and
 * password hashes are carried over (see lib/password.ts) so people can sign
 * in with their old password.
 *
 * Not imported on purpose: IP addresses (except bans), signatures, profile
 * websites, avatars, real names and messenger fields, private-forum content.
 */
import type { Db } from "../../db/index.js";
import { now } from "../../db/index.js";
import { bbcodeToMarkdown, decodeEntities } from "../../lib/bbcode.js";
import { plainText, renderMarkdown } from "../../lib/markdown.js";
import { legacyHash } from "../../lib/password.js";
import { looksLikeSpamText, profileSignals, recountAll, spamAudit, type Signal } from "../../lib/spam.js";
import { slugify } from "../../lib/util.js";
import { openSource, type Source, type SourceRow } from "./source.js";

export interface ImportOptions {
  /** dump file path (.sql / .sql.gz) or mysql://user:pass@host/db */
  source: string;
  /** table prefix; auto-detected when omitted */
  prefix?: string;
  /** skip users with no posts and no subscriptions registered more than N days ago */
  skipInactiveDays?: number;
  /** spam decisions to leave out (users are dropped with all their posts) */
  exclude?: { users: number[]; posts: number[] };
  /** delete existing forum data first (settings, OAuth clients and the audit log stay) */
  replace?: boolean;
  /** run the spam audit after the import (default true) */
  audit?: boolean;
  /** extra hosts the spam audit should not count as suspicious (e.g. the board's own) */
  allowDomains?: string[];
  log?: (m: string) => void;
}

export interface Count {
  imported: number;
  skipped: Record<string, number>;
}

export interface ImportReport {
  flavor: "punbb" | "fluxbb";
  version: string;
  prefix: string;
  source: string;
  durationMs: number;
  categories: Count;
  forums: Count;
  users: Count;
  topics: Count;
  posts: Count;
  subscriptions: Count;
  forumSubscriptions: Count;
  bans: Count;
  reports: Count;
  settings: string[];
  mojibakeFixed: number;
  renamedUsers: { id: number; from: string; to: string }[];
  emailsCleared: { id: number; email: string }[];
  /** source-only spam signals per user (signature, profile website) */
  userSignals: Map<number, Signal[]>;
  audit: { users: number; posts: number } | null;
  warnings: string[];
}

const count = (): Count => ({ imported: 0, skipped: {} });
const skip = (c: Count, why: string) => {
  c.skipped[why] = (c.skipped[why] ?? 0) + 1;
};

// ---------------------------------------------------------------------------
// Mojibake: UTF-8 bytes that were decoded as cp1252/latin1 and stored again
// ---------------------------------------------------------------------------

const CP1252: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87,
  0x02c6: 0x88, 0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91,
  0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98,
  0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b, 0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};
const CP1252_CHARS = Object.keys(CP1252).map((c) => String.fromCharCode(Number(c))).join("");
/** Runs of characters representable in cp1252 that contain a typical UTF-8 lead byte (Â-ô). */
const RUN_RE = new RegExp(`[\\x00-\\xff${CP1252_CHARS}]*[\\xc2-\\xf4][\\x00-\\xff${CP1252_CHARS}]*`, "g");
const utf8 = new TextDecoder("utf-8", { fatal: true });

function fixRun(run: string): string {
  const bytes = new Uint8Array(run.length);
  for (let i = 0; i < run.length; i++) {
    const c = run.charCodeAt(i);
    bytes[i] = c <= 0xff ? c : CP1252[c];
  }
  try {
    const out = utf8.decode(bytes);
    return out.length < run.length ? out : run;
  } catch {
    return run;
  }
}

export function fixMojibake(s: string): string {
  if (!s || !/[\xc2-\xf4]/.test(s)) return s;
  let cur = s;
  for (let pass = 0; pass < 2; pass++) {
    const next = cur.replace(RUN_RE, fixRun);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

// ---------------------------------------------------------------------------

const LOCALES: Record<string, string> = {
  english: "en", czech: "cs", slovak: "sk", german: "de", french: "fr", spanish: "es", italian: "it",
  polish: "pl", russian: "ru", dutch: "nl", portuguese: "pt", swedish: "sv", hungarian: "hu",
  danish: "da", norwegian: "no", finnish: "fi", greek: "el", turkish: "tr", ukrainian: "uk",
};

const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const int = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
};
const stripHtml = (s: string) => decodeEntities(s.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "")).trim();

function detectPrefix(tables: string[]): string {
  const set = new Set(tables);
  const found = tables
    .filter((t) => t.endsWith("posts"))
    .map((t) => t.slice(0, -"posts".length))
    .filter((p) => set.has(p + "topics") && set.has(p + "users") && set.has(p + "forums"));
  if (found.length === 1) return found[0];
  if (!found.length) throw new Error("no PunBB/FluxBB tables found (looked for <prefix>posts, topics, users, forums)");
  throw new Error(`several forums in this source, pick one with --prefix: ${found.map((p) => p || "(no prefix)").join(", ")}`);
}

async function collect(src: Source, table: string): Promise<SourceRow[]> {
  const out: SourceRow[] = [];
  for await (const r of src.rows(table)) out.push(r);
  return out;
}

export async function importForum(db: Db, opts: ImportOptions): Promise<ImportReport> {
  const started = Date.now();
  const log = opts.log ?? (() => {});
  const src = await openSource(opts.source);
  try {
    return await run(db, src, opts, log, started);
  } finally {
    await src.close();
  }
}

async function run(db: Db, src: Source, opts: ImportOptions, log: (m: string) => void, started: number): Promise<ImportReport> {
  const tables = await src.tables();
  const prefix = opts.prefix ?? detectPrefix(tables);
  const T = (n: string) => prefix + n;
  const has = (n: string) => tables.includes(T(n));
  for (const t of ["posts", "topics", "users", "forums"]) if (!has(t)) throw new Error(`table ${T(t)} not found`);

  const config = new Map<string, string>();
  if (has("config")) for await (const r of src.rows(T("config"))) config.set(str(r.conf_name), str(r.conf_value));
  const version = config.get("o_cur_version") ?? "";
  const userCols = await src.columns(T("users"));
  const isPun13 = has("extensions") || userCols.includes("salt");
  const flavor: "punbb" | "fluxbb" = isPun13 || version.startsWith("1.2") ? "punbb" : "fluxbb";
  // group constants differ between the lines
  const GUEST = isPun13 ? 2 : 3;
  const UNVERIFIED = flavor === "punbb" && !isPun13 ? 32000 : 0;
  log(`source: ${src.describe}, ${flavor} ${version || "(version unknown)"}, prefix "${prefix}"`);

  const report: ImportReport = {
    flavor, version, prefix, source: src.describe, durationMs: 0,
    categories: count(), forums: count(), users: count(), topics: count(), posts: count(),
    subscriptions: count(), forumSubscriptions: count(), bans: count(), reports: count(),
    settings: [], mojibakeFixed: 0, renamedUsers: [], emailsCleared: [], userSignals: new Map(), audit: null, warnings: [],
  };
  const fix = (s: string) => {
    const f = fixMojibake(s);
    if (f !== s) report.mojibakeFixed++;
    return f;
  };

  const existing = db.value<number>("SELECT COUNT(*) FROM posts") ?? 0;
  if (existing > 0 && !opts.replace) throw new Error(`the database already has ${existing} posts; use replace to overwrite forum data`);

  // --- groups --------------------------------------------------------------
  const groups = has("groups") ? await collect(src, T("groups")) : [];
  const modGroups = new Set<number>();
  for (const g of groups) {
    const id = int(g.g_id);
    if (id === 1) continue;
    if ("g_moderator" in g ? int(g.g_moderator) === 1 : id === 2 && !isPun13) modGroups.add(id);
  }
  const groupTitle = new Map(groups.map((g) => [int(g.g_id), str(g.g_user_title) || ""]));

  // --- first pass over posts: per-user counts and the first post of each topic
  log("scanning posts…");
  const exclUsers = new Set(opts.exclude?.users ?? []);
  const exclPosts = new Set(opts.exclude?.posts ?? []);
  const userPosts = new Map<number, number>();
  const topicFirst = new Map<number, { id: number; poster: number }>();
  for await (const p of src.rows(T("posts"))) {
    const id = int(p.id), tid = int(p.topic_id), uid = int(p.poster_id);
    userPosts.set(uid, (userPosts.get(uid) ?? 0) + 1);
    const f = topicFirst.get(tid);
    if (!f || id < f.id) topicFirst.set(tid, { id, poster: uid });
  }

  const topicSubTable = has("topic_subscriptions") ? "topic_subscriptions" : has("subscriptions") ? "subscriptions" : null;
  const topicSubs = topicSubTable ? await collect(src, T(topicSubTable)) : [];
  const forumSubs = has("forum_subscriptions") ? await collect(src, T("forum_subscriptions")) : [];
  const userSubs = new Map<number, number>();
  for (const s of [...topicSubs, ...forumSubs]) userSubs.set(int(s.user_id), (userSubs.get(int(s.user_id)) ?? 0) + 1);

  // --- bans ----------------------------------------------------------------
  const t0 = now();
  const banRows = has("bans") ? await collect(src, T("bans")) : [];
  const activeBans = banRows.filter((b) => !b.expire || int(b.expire) > t0);
  const bannedNames = new Set(activeBans.map((b) => str(b.username).trim().toLowerCase()).filter(Boolean));
  const bannedEmails = activeBans.map((b) => str(b.email).trim().toLowerCase()).filter(Boolean);
  // same rule as PunBB/FluxBB: a full address matches exactly, a bare domain matches "@domain"
  const emailBanned = (email: string) => {
    const e = email.toLowerCase();
    return bannedEmails.some((b) => e === b || (!b.includes("@") && e.includes("@" + b)));
  };

  // --- private forums ------------------------------------------------------
  const privateForums = new Set<number>();
  const lockedForums = new Set<number>();
  if (has("forum_perms")) {
    const memberGroup = int(config.get("o_default_user_group") ?? (isPun13 ? 3 : 4));
    for (const p of await collect(src, T("forum_perms"))) {
      const gid = int(p.group_id), fid = int(p.forum_id);
      if (gid === GUEST && int(p.read_forum) === 0) privateForums.add(fid);
      if (gid === memberGroup && int(p.post_topics) === 0 && int(p.post_replies) === 0) lockedForums.add(fid);
    }
  }

  // --- users, sorted so the most active account keeps a duplicate email ---
  const userRows = (await collect(src, T("users"))).sort((a, b) => (userPosts.get(int(b.id)) ?? 0) - (userPosts.get(int(a.id)) ?? 0) || int(a.id) - int(b.id));

  log("writing…");
  db.exec("BEGIN IMMEDIATE");
  try {
    if (opts.replace) {
      db.exec(`
        DELETE FROM posts_fts; DELETE FROM spam_candidates WHERE decision IS NULL;
        DELETE FROM reports; DELETE FROM topic_reads; DELETE FROM subscriptions; DELETE FROM forum_subscriptions;
        DELETE FROM attachments; DELETE FROM posts; DELETE FROM topics; DELETE FROM forums; DELETE FROM categories;
        DELETE FROM bans; DELETE FROM tokens; DELETE FROM sessions; DELETE FROM user_identities; DELETE FROM users;
      `);
    }

    // settings
    const setSetting = (k: string, v: string) => {
      db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", k, v);
      report.settings.push(k);
    };
    if (config.get("o_board_title")) setSetting("board.title", fix(stripHtml(config.get("o_board_title")!)));
    if (config.get("o_board_desc")) setSetting("board.description", fix(stripHtml(config.get("o_board_desc")!)));
    if (config.get("o_announcement") === "1" && config.get("o_announcement_message")) {
      setSetting("board.announcement", fix(stripHtml(config.get("o_announcement_message")!)));
    }
    if (config.has("o_regs_allow")) setSetting("registration.open", config.get("o_regs_allow") === "1" ? "1" : "0");

    // categories
    const cats = new Set<number>();
    if (has("categories")) {
      for await (const c of src.rows(T("categories"))) {
        db.run("INSERT INTO categories (id, name, position) VALUES (?, ?, ?)", int(c.id), fix(str(c.cat_name)) || "Category", int(c.disp_position));
        cats.add(int(c.id));
        report.categories.imported++;
      }
    }

    // forums
    const forums = new Set<number>();
    for await (const f of src.rows(T("forums"))) {
      const id = int(f.id);
      if (str(f.redirect_url).trim()) {
        skip(report.forums, "redirect forum");
        continue;
      }
      if (privateForums.has(id)) {
        skip(report.forums, "not readable by guests");
        report.warnings.push(`forum ${id} "${str(f.forum_name)}" is hidden from guests and was not imported (mcpBB has no private forums)`);
        continue;
      }
      const name = fix(str(f.forum_name)) || `Forum ${id}`;
      db.run(
        "INSERT INTO forums (id, category_id, name, slug, description, position, locked) VALUES (?, ?, ?, ?, ?, ?, ?)",
        id, cats.has(int(f.cat_id)) ? int(f.cat_id) : null, name, slugify(name), fix(stripHtml(str(f.forum_desc))), int(f.disp_position), lockedForums.has(id) ? 1 : 0,
      );
      forums.add(id);
      report.forums.imported++;
    }

    // users
    const users = new Set<number>();
    const names = new Set<string>();
    const emails = new Set<string>();
    const inactiveBefore = opts.skipInactiveDays !== undefined ? t0 - opts.skipInactiveDays * 86400 : null;
    for (const u of userRows) {
      const id = int(u.id);
      const gid = int(u.group_id);
      const registered = int(u.registered);
      const posts = userPosts.get(id) ?? 0;
      if (id === 1 || gid === GUEST) {
        skip(report.users, "guest account");
        continue;
      }
      if (exclUsers.has(id)) {
        skip(report.users, "excluded as spam");
        continue;
      }
      let status = "active";
      if (gid === UNVERIFIED) {
        if (registered < t0 - 3 * 86400) {
          skip(report.users, "never activated");
          continue;
        }
        status = "pending";
      }
      const staff = gid === 1 || modGroups.has(gid);
      if (inactiveBefore !== null && !staff && posts === 0 && !userSubs.get(id) && registered < inactiveBefore) {
        skip(report.users, `no posts, registered over ${opts.skipInactiveDays} days ago`);
        continue;
      }
      let username = fix(str(u.username)).trim() || `user${id}`;
      if (names.has(username.toLowerCase())) {
        const to = `${username}-${id}`;
        report.renamedUsers.push({ id, from: username, to });
        username = to;
      }
      names.add(username.toLowerCase());
      let email: string | null = str(u.email).trim() || null;
      if (email && emails.has(email.toLowerCase())) {
        report.emailsCleared.push({ id, email });
        email = null;
      }
      if (email) emails.add(email.toLowerCase());
      if (status === "active" && (bannedNames.has(str(u.username).trim().toLowerCase()) || (email && emailBanned(email)))) status = "banned";
      const role = gid === 1 ? "admin" : modGroups.has(gid) ? "moderator" : "member";
      const title = fix(str(u.title)).trim() || null;
      const lang = LOCALES[str(u.language).trim().toLowerCase()] ?? null;
      db.run(
        `INSERT INTO users (id, username, email, email_verified, password_hash, role, status, title, locale,
                            notify_replies, created_at, last_seen_at, admin_note, imported_from)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, username, email, status === "pending" ? 0 : 1, legacyHash(str(u.password), str(u.salt) || null),
        role, status, title && title !== groupTitle.get(gid) ? title : null, lang,
        "auto_notify" in u ? (int(u.auto_notify) ? 1 : 0) : 1,
        registered || t0, int(u.last_visit) || null, str(u.admin_note).trim() || null, `${flavor}-${version || "?"}`,
      );
      users.add(id);
      report.users.imported++;
      const signals = profileSignals({ signature: fix(str(u.signature)), url: str(u.url), postCount: posts }, { allowDomains: opts.allowDomains });
      if (signals.length) report.userSignals.set(id, signals);
    }

    // topics
    const topics = new Map<number, { subject: string; firstPost: number }>();
    let shadows = 0;
    for await (const t of src.rows(T("topics"))) {
      const id = int(t.id);
      if (t.moved_to !== null && t.moved_to !== undefined && str(t.moved_to) !== "" && int(t.moved_to) !== 0) {
        shadows++;
        skip(report.topics, "redirect left after a move");
        continue;
      }
      if (!forums.has(int(t.forum_id))) {
        skip(report.topics, "forum not imported");
        continue;
      }
      const first = topicFirst.get(id);
      if (!first) {
        skip(report.topics, "no posts");
        continue;
      }
      if (exclPosts.has(first.id) || exclUsers.has(first.poster)) {
        skip(report.topics, "excluded as spam");
        continue;
      }
      const subject = fix(decodeEntities(str(t.subject))).trim() || "(no subject)";
      db.run(
        `INSERT INTO topics (id, forum_id, subject, slug, user_id, author_name, created_at, num_views, closed, sticky)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        id, int(t.forum_id), subject, slugify(subject), fix(str(t.poster)) || "Guest", int(t.posted), int(t.num_views),
        int(t.closed) ? 1 : 0, int(t.sticky) ? 1 : 0,
      );
      topics.set(id, { subject, firstPost: first.id });
      report.topics.imported++;
    }
    if (shadows) log(`skipped ${shadows} moved-topic redirects`);

    // posts
    log("converting posts…");
    for await (const p of src.rows(T("posts"))) {
      const id = int(p.id), tid = int(p.topic_id), uid = int(p.poster_id);
      const topic = topics.get(tid);
      if (!topic) {
        skip(report.posts, "topic not imported");
        continue;
      }
      if (exclPosts.has(id) || exclUsers.has(uid)) {
        skip(report.posts, "excluded as spam");
        continue;
      }
      const body = bbcodeToMarkdown(fix(str(p.message)));
      db.run(
        `INSERT INTO posts (id, topic_id, user_id, author_name, body, html, created_at, edited_at, edited_by, status, via)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'visible', 'import')`,
        id, tid, users.has(uid) ? uid : null, fix(str(p.poster)) || "Guest", body, renderMarkdown(body),
        int(p.posted), int(p.edited) || null, str(p.edited_by) ? fix(str(p.edited_by)) : null,
      );
      db.run("INSERT INTO posts_fts (rowid, subject, body) VALUES (?, ?, ?)", id, topic.firstPost === id ? topic.subject : "", plainText(body));
      report.posts.imported++;
    }

    recountAll(db);
    db.exec(`
      UPDATE topics SET user_id = (SELECT user_id FROM posts WHERE posts.id = topics.first_post_id);
      UPDATE users SET trusted = 1 WHERE EXISTS (SELECT 1 FROM posts p WHERE p.user_id = users.id AND p.status = 'visible');
    `);

    // subscriptions
    for (const s of topicSubs) {
      const uid = int(s.user_id), tid = int(s.topic_id);
      if (!users.has(uid) || !topics.has(tid)) {
        skip(report.subscriptions, "user or topic not imported");
        continue;
      }
      db.run("INSERT OR IGNORE INTO subscriptions (user_id, topic_id) VALUES (?, ?)", uid, tid);
      report.subscriptions.imported++;
    }
    for (const s of forumSubs) {
      const uid = int(s.user_id), fid = int(s.forum_id);
      if (!users.has(uid) || !forums.has(fid)) {
        skip(report.forumSubscriptions, "user or forum not imported");
        continue;
      }
      db.run("INSERT OR IGNORE INTO forum_subscriptions (user_id, forum_id) VALUES (?, ?)", uid, fid);
      report.forumSubscriptions.imported++;
    }

    // bans
    for (const b of banRows) {
      if (b.expire && int(b.expire) <= t0) {
        skip(report.bans, "expired");
        continue;
      }
      const reason = str(b.message).trim() || null;
      const expires = int(b.expire) || null;
      const creator = int(b.ban_creator) || null;
      const entries: [string, string][] = [];
      if (str(b.username).trim()) entries.push(["username", str(b.username).trim()]);
      if (str(b.email).trim()) entries.push(["email", str(b.email).trim()]);
      for (const ip of str(b.ip).split(/\s+/).filter(Boolean)) entries.push(["ip", ip]);
      for (const [kind, value] of entries) {
        db.run("INSERT INTO bans (kind, value, reason, expires_at, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)", kind, value, reason, expires, t0, creator);
      }
      report.bans.imported++;
    }

    // reports
    if (has("reports")) {
      const postIds = new Set(db.all<{ id: number }>("SELECT id FROM posts").map((r) => r.id));
      for await (const r of src.rows(T("reports"))) {
        const pid = int(r.post_id);
        if (!postIds.has(pid)) {
          skip(report.reports, "post not imported");
          continue;
        }
        // spammers used the report form as a free posting box
        if (looksLikeSpamText(str(r.message), { allowDomains: opts.allowDomains })) {
          skip(report.reports, "spam in the report text");
          continue;
        }
        const by = int(r.reported_by);
        const zappedBy = int(r.zapped_by);
        db.run(
          "INSERT INTO reports (id, post_id, user_id, reason, created_at, resolved_at, resolved_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
          int(r.id), pid, users.has(by) ? by : null, fix(str(r.message)).trim() || "(no reason given)", int(r.created),
          int(r.zapped) || null, users.has(zappedBy) ? zappedBy : null,
        );
        report.reports.imported++;
      }
    }

    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }

  if (report.renamedUsers.length) report.warnings.push(`${report.renamedUsers.length} duplicate usernames were renamed`);
  if (report.emailsCleared.length) report.warnings.push(`${report.emailsCleared.length} accounts shared an email with a more active account; their email was cleared`);
  if (opts.audit !== false) {
    log("spam audit…");
    report.audit = spamAudit(db, report.userSignals, { allowDomains: opts.allowDomains });
  }
  report.durationMs = Date.now() - started;
  return report;
}

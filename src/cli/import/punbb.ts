/**
 * Import from PunBB 1.2 / 1.3 / 1.4 and FluxBB 1.4 / 1.5.
 *
 * Original IDs of categories, forums, topics, posts and users are kept, so
 * old URLs (viewtopic.php?id=…, ?pid=…) can be redirected one to one, and
 * password hashes are carried over (see lib/password.ts) so people can sign
 * in with their old password.
 *
 * Forums guests cannot read become private forums (members only, or for the
 * custom groups that may read them); moderators listed on a forum moderate
 * it. Signatures, avatars (with the board's directory) and private messages
 * of PunBB's pun_pm extension come along.
 *
 * Not imported on purpose: IP addresses (except bans), profile websites,
 * real names and messenger fields, redirect forums.
 */
import { join } from "node:path";
import { existsSync } from "node:fs";
import type { Db } from "../../db/index.js";
import { now } from "../../db/index.js";
import { bbcodeToMarkdown, decodeEntities } from "../../lib/bbcode.js";
import { plainText, renderMarkdown } from "../../lib/markdown.js";
import { legacyHash } from "../../lib/password.js";
import { looksLikeSpamText, profileSignals, recountAll } from "../../lib/spam.js";
import { slugify } from "../../lib/util.js";
import {
  collect, finishReport, fixer, importAvatar, importSignature, int, newReport, refuseOverExisting, settingWriter, skip, str, stripHtml, uniqueIdentity, wipeForum,
  type ImportOptions, type ImportReport,
} from "./common.js";
import type { Source } from "./source.js";

const LOCALES: Record<string, string> = {
  english: "en", czech: "cs", slovak: "sk", german: "de", french: "fr", spanish: "es", italian: "it",
  polish: "pl", russian: "ru", dutch: "nl", portuguese: "pt", swedish: "sv", hungarian: "hu",
  danish: "da", norwegian: "no", finnish: "fi", greek: "el", turkish: "tr", ukrainian: "uk",
};

export async function importPunbb(
  db: Db, src: Source, tables: string[], prefix: string, opts: ImportOptions, log: (m: string) => void, started: number,
): Promise<ImportReport> {
  const T = (n: string) => prefix + n;
  const has = (n: string) => tables.includes(T(n));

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

  const report = newReport(flavor, version, prefix, src);
  const fix = fixer(report);
  refuseOverExisting(db, opts);
  if (opts.boardDir && !opts.uploadsDir) throw new Error("boardDir needs uploadsDir");
  if (opts.boardDir && !existsSync(opts.boardDir)) throw new Error(`no such directory: ${opts.boardDir}`);

  // --- groups --------------------------------------------------------------
  const groups = has("groups") ? await collect(src, T("groups")) : [];
  const modGroups = new Set<number>();
  for (const g of groups) {
    const id = int(g.g_id);
    if (id === 1) continue;
    if ("g_moderator" in g ? int(g.g_moderator) === 1 : id === 2 && !isPun13) modGroups.add(id);
  }
  const groupTitle = new Map(groups.map((g) => [int(g.g_id), str(g.g_user_title) || ""]));
  const groupReads = new Map(groups.map((g) => [int(g.g_id), "g_read_board" in g ? int(g.g_read_board) === 1 : true]));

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

  // --- who reads which forum -----------------------------------------------
  // a forum_perms row overrides the group's board-wide g_read_board for one forum
  const memberGroup = int(config.get("o_default_user_group") ?? (isPun13 ? 3 : 4));
  const perms = has("forum_perms") ? await collect(src, T("forum_perms")) : [];
  const perm = (gid: number, fid: number) => perms.find((p) => int(p.group_id) === gid && int(p.forum_id) === fid);
  const reads = (gid: number, fid: number) => {
    const p = perm(gid, fid);
    return p ? int(p.read_forum) === 1 : groupReads.get(gid) ?? true;
  };
  const lockedForums = new Set<number>();
  for (const p of perms) {
    if (int(p.group_id) === memberGroup && int(p.post_topics) === 0 && int(p.post_replies) === 0) lockedForums.add(int(p.forum_id));
  }
  /** groups an admin made: not admins, moderators, guests or the default member group */
  const ownGroups = groups.filter((g) => {
    const id = int(g.g_id);
    return id !== 1 && id !== GUEST && id !== memberGroup && !modGroups.has(id) && id !== UNVERIFIED;
  });
  const readers = (fid: number): { access: "public" | "members" | "groups"; groups: number[] } => {
    if (reads(GUEST, fid)) return { access: "public", groups: [] };
    if (reads(memberGroup, fid)) return { access: "members", groups: [] };
    return { access: "groups", groups: ownGroups.map((g) => int(g.g_id)).filter((g) => reads(g, fid)) };
  };

  const avatarsOn = config.get("o_avatars") === "1";
  const avatarsDir = config.get("o_avatars_dir") || "img/avatars";

  // --- users, sorted so the most active account keeps a duplicate email ---
  const userRows = (await collect(src, T("users"))).sort((a, b) => (userPosts.get(int(b.id)) ?? 0) - (userPosts.get(int(a.id)) ?? 0) || int(a.id) - int(b.id));

  log("writing…");
  db.exec("BEGIN IMMEDIATE");
  try {
    if (opts.replace) wipeForum(db);

    // settings
    const setSetting = settingWriter(db, report);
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
    const groupForums = new Map<number, number[]>();
    const forumMods = new Map<number, number[]>();
    for await (const f of src.rows(T("forums"))) {
      const id = int(f.id);
      if (str(f.redirect_url).trim()) {
        skip(report.forums, "redirect forum");
        continue;
      }
      const name = fix(str(f.forum_name)) || `Forum ${id}`;
      const who = readers(id);
      db.run(
        "INSERT INTO forums (id, category_id, name, slug, description, position, locked, access) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id, cats.has(int(f.cat_id)) ? int(f.cat_id) : null, name, slugify(name), fix(stripHtml(str(f.forum_desc))), int(f.disp_position),
        lockedForums.has(id) && who.access !== "groups" ? 1 : 0, who.access,
      );
      if (who.access === "groups") groupForums.set(id, who.groups);
      if (who.access === "members" && ownGroups.some((g) => !reads(int(g.g_id), id))) {
        report.warnings.push(`forum ${id} "${name}" is open to all signed-in members; in ${flavor} some groups could not read it`);
      }
      // PunBB keeps a forum's moderators as a serialized PHP array: username => user id
      const mods = [...str(f.moderators).matchAll(/;i:(\d+);/g)].map((m) => Number(m[1]));
      if (mods.length) forumMods.set(id, mods);
      forums.add(id);
      report.forums.imported++;
    }
    const privateCount = [...forums].filter((id) => db.value("SELECT access FROM forums WHERE id = ?", id) !== "public").length;
    if (privateCount) report.warnings.push(`${privateCount} forums are private (members only or for groups); check them under Admin → Forums`);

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
      const { username, email } = uniqueIdentity(report, names, emails, id, fix(str(u.username)).trim() || `user${id}`, str(u.email).trim() || null);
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
      if (str(u.signature).trim()) importSignature(db, report, id, bbcodeToMarkdown(fix(str(u.signature))));
      // avatars: <avatars dir>/<user id>.<gif|jpg|png>; PunBB 1.3+ records the type, older lines have to look
      const avatarType = "avatar" in u ? int(u.avatar) : null;
      if (avatarType !== 0 && opts.boardDir && avatarsOn) {
        const exts = avatarType ? [["", "gif", "jpg", "png"][avatarType] ?? ""] : ["gif", "jpg", "png"];
        const file = exts.map((e) => join(opts.boardDir!, avatarsDir, `${id}.${e}`)).find((f) => existsSync(f));
        if (file) importAvatar(db, report, opts.uploadsDir!, id, file);
        else if (avatarType) skip(report.avatars, "file missing");
      } else if (avatarType && avatarsOn) skip(report.avatars, "board directory not given");
    }
    if (report.avatars.skipped["board directory not given"]) {
      report.warnings.push(`${report.avatars.skipped["board directory not given"]} profile pictures were not copied; import again with the board's directory (--board-dir <dir>)`);
    } else if (avatarsOn && !opts.boardDir && !userCols.includes("avatar")) {
      report.warnings.push("profile pictures were not copied; import again with the board's directory (--board-dir <dir>)");
    }

    // custom groups that open private forums, with their members (a PunBB member is in one group)
    const needed = new Set([...groupForums.values()].flat());
    for (const g of ownGroups) {
      const gid = int(g.g_id);
      if (!needed.has(gid)) continue;
      db.run("INSERT INTO groups (id, name, description, created_at) VALUES (?, ?, '', ?)", gid, fix(str(g.g_title)).slice(0, 60) || `Group ${gid}`, t0);
      for (const u of userRows) if (int(u.group_id) === gid && users.has(int(u.id))) db.run("INSERT INTO group_members (group_id, user_id) VALUES (?, ?)", gid, int(u.id));
      report.groups.imported++;
    }
    for (const [fid, gids] of groupForums) {
      for (const gid of gids) db.run("INSERT OR IGNORE INTO forum_groups (forum_id, group_id) VALUES (?, ?)", fid, gid);
      if (!gids.length) report.warnings.push(`forum ${fid} is readable only by admins and moderators`);
    }
    for (const [fid, ids] of forumMods) {
      for (const uid of ids) {
        if (!users.has(uid)) {
          skip(report.forumModerators, "user not imported");
          continue;
        }
        if (db.value("SELECT role FROM users WHERE id = ?", uid) !== "member") continue;
        if (db.run("INSERT OR IGNORE INTO forum_moderators (forum_id, user_id) VALUES (?, ?)", fid, uid).changes) report.forumModerators.imported++;
      }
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

    // private messages of PunBB's pun_pm extension (1.3/1.4): one row per message and receiver
    if (has("pun_pm_messages")) {
      const nameOf = new Map(userRows.map((u) => [int(u.id), fix(str(u.username))]));
      for await (const m of src.rows(T("pun_pm_messages"))) {
        const id = int(m.id), from = int(m.sender_id), to = int(m.receiver_id);
        const st = str(m.status);
        if (st === "draft") {
          skip(report.messages, "draft");
          continue;
        }
        if (exclUsers.has(from) || !users.has(to) && !users.has(from)) {
          skip(report.messages, exclUsers.has(from) ? "excluded as spam" : "nobody imported");
          continue;
        }
        const body = bbcodeToMarkdown(fix(str(m.body)));
        const at = int(m.lastedited_at) || t0;
        db.run(
          "INSERT INTO messages (id, thread_id, sender_id, sender_name, subject, body, html, created_at, sender_deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          id, id, users.has(from) ? from : null, nameOf.get(from) || "Guest",
          fix(str(m.subject)).slice(0, 120) || "(no subject)", body, renderMarkdown(body), at, int(m.deleted_by_sender) || !users.has(from) ? 1 : 0,
        );
        if (users.has(to)) {
          db.run("INSERT INTO message_recipients (message_id, user_id, read_at, deleted) VALUES (?, ?, ?, ?)",
            id, to, int(m.read_at) || (st === "read" ? at : null), int(m.deleted_by_receiver) ? 1 : 0);
        }
        report.messages.imported++;
      }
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

  return finishReport(db, report, opts, log, started);
}

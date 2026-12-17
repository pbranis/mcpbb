/**
 * Import from phpBB 3.0 / 3.1 / 3.2 / 3.3 (MySQL or MariaDB).
 *
 * Original IDs of forums, topics, posts and users are kept, so old URLs
 * (viewtopic.php?t=…, ?p=…, memberlist.php?mode=viewprofile&u=…) redirect one
 * to one, and password hashes (bcrypt, argon2, phpass, phpBB2 md5, combined and $CP$ hashes) are carried
 * over so people can sign in with their old password.
 *
 * phpBB categories become mcpBB categories and subforums stay subforums.
 * Forums guests cannot read become private forums: open to signed-in members,
 * or to the phpBB groups that may read them. Moderators of single forums,
 * polls, private messages, signatures, unapproved posts (into the moderation
 * queue) and soft-deleted posts (restorable by moderators) come along.
 * Attachments and avatars are copied when the board's directory is given.
 *
 * Not imported on purpose: IP addresses (except bans), profile fields,
 * drafts, bookmarks, warnings, link forums, remote and Gravatar avatars.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Db } from "../../db/index.js";
import { now } from "../../db/index.js";
import { cleanFilename, EXT, sniffMime } from "../../forum/attachments.js";
import { bbcodeToMarkdown } from "../../lib/bbcode.js";
import { plainText, renderMarkdown } from "../../lib/markdown.js";
import { phpbbHash } from "../../lib/password.js";
import { looksLikeSpamText, profileSignals, recountAll } from "../../lib/spam.js";
import { slugify } from "../../lib/util.js";
import {
  collect, finishReport, fixer, importAvatar, importSignature, int, newReport, refuseOverExisting, settingWriter, skip, str, uniqueIdentity, wipeForum,
  type ImportOptions, type ImportReport,
} from "./common.js";
import type { Source, SourceRow } from "./source.js";

// phpBB constants
const ANONYMOUS = 1;
const USER_INACTIVE = 1, USER_IGNORE = 2, USER_FOUNDER = 3;
const INACTIVE_REGISTER = 1, INACTIVE_MANUAL = 3;
const FORUM_CAT = 0, FORUM_POST = 1;
const ITEM_LOCKED = 1, ITEM_MOVED = 2;
const ITEM_APPROVED = 1, ITEM_DELETED = 2;
const POST_NORMAL = 0, POST_GLOBAL = 3;
const GROUP_SPECIAL = 3;
const AVATAR_UPLOAD = 1, AVATAR_GALLERY = 3;
const USER_ACTIVATION_DISABLE = "3";

// ---------------------------------------------------------------------------
// Stored text → BBCode source
// ---------------------------------------------------------------------------

/** Decodes the entities phpBB writes: its htmlspecialchars escaping and numeric references. */
export function decodeHtml(s: string): string {
  return s.replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|quot|amp|lt|gt|apos|nbsp);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) ? String.fromCodePoint(cp) : m;
    }
    return ({ quot: '"', amp: "&", lt: "<", gt: ">", apos: "'", nbsp: " " } as Record<string, string>)[e.toLowerCase()];
  });
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Turns a stored phpBB text (post, signature, forum description) back into
 * the BBCode its author typed.
 *
 * - phpBB 3.2+ stores s9e TextFormatter XML; the source is the XML without
 *   its markup (s9e's Unparser: strip_tags + html_entity_decode).
 * - phpBB 3.0/3.1 (and 3.2+ posts the reparser has not reached) store
 *   escaped text with the post's bbcode_uid in every tag, smilies and
 *   clickable links as HTML wrapped in marker comments.
 */
export function phpbbToBbcode(text: string, uid = ""): string {
  if (!text) return "";
  let s = text.replace(/\r\n?/g, "\n");
  const t = s.trim();
  if (/^<[rt][\s>]/.test(t) && /<\/[rt]>$/.test(t)) {
    // a line break is <br/> followed by the newline itself; keep the break if a writer dropped the newline
    s = decodeHtml(t.replace(/<br\s*\/>(?!\n)/g, "\n").replace(/<[^>]*>/g, ""));
  } else {
    if (uid) {
      // [b:uid] [/b:uid] [quote=&quot;a&quot;:uid] [/list:u:uid] [*:uid] [/*:m:uid]
      s = s.replace(new RegExp(`\\[(\\/?)([a-z*][a-z0-9_*-]*)(=[^\\]]*?)?(?::[a-z])?:${escapeRe(uid)}\\]`, "gi"), "[$1$2$3]");
    }
    s = s
      // smilies: <!-- s:) --><img src="{SMILIES_PATH}/…" alt=":)" … /><!-- s:) -->
      .replace(/<!-- s(.*?) -->[\s\S]*?<!-- s\1 -->/g, "$1")
      // clickable links: <!-- m --><a class="postlink" href="URL">text</a><!-- m --> (m, w, l, e)
      .replace(/<!-- ([mwle]) --><a\b[^>]*?href="([^"]*)"[^>]*>[\s\S]*?<\/a><!-- \1 -->/g, (_, kind: string, href: string) =>
        kind === "e" ? href.replace(/^mailto:/i, "") : href)
      .replace(/<!-- ia\d+ -->/g, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<a\b[^>]*?href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, "[url=$1]$2[/url]")
      .replace(/<[^>]*>/g, "");
    s = decodeHtml(s);
  }
  // [quote="alice" post_id=12 time=1500000000 user_id=2] → [quote="alice"]
  return s.replace(/\[quote=("[^"\]\n]*"|[^\]\n]*?)(?:\s+(?:post_id|time|user_id|msg_id)=\d+)+\]/gi, (_, who: string) =>
    `[quote=${who.startsWith('"') ? who : `"${who}"`}]`);
}

/** Plain text of a short phpBB text (forum description, announcement). */
function phpbbPlain(text: string, uid = ""): string {
  return phpbbToBbcode(text, uid).replace(/\[\/?[a-z*][^\]]*\]/gi, "").replace(/\n{3,}/g, "\n\n").trim();
}

// ---------------------------------------------------------------------------
// Permissions: which forums guests can read and members can post in
// ---------------------------------------------------------------------------

type Can = ((who: { groups: number[]; user?: number }, forumId: number, option: string) => boolean) & {
  /** users with their own permission rows on a forum */
  usersOn: (forumId: number) => number[];
};

/** phpBB's ACL for forum options; null when the source has no permission tables. */
async function loadAcl(src: Source, T: (n: string) => string, has: (n: string) => boolean): Promise<Can | null> {
  if (!has("acl_options") || !has("acl_groups")) return null;
  const optionId = new Map<string, number>();
  for await (const r of src.rows(T("acl_options"))) optionId.set(str(r.auth_option), int(r.auth_option_id));
  const roles = new Map<number, Map<number, number>>();
  if (has("acl_roles_data")) {
    for await (const r of src.rows(T("acl_roles_data"))) {
      const role = int(r.role_id);
      if (!roles.has(role)) roles.set(role, new Map());
      roles.get(role)!.set(int(r.auth_option_id), int(r.auth_setting));
    }
  }
  const groupRows = await collect(src, T("acl_groups"));
  const userRows = has("acl_users") ? await collect(src, T("acl_users")) : [];
  // ACL_YES = 1, ACL_NEVER = 0 (wins over any yes), ACL_NO = -1
  const can = (who: { groups: number[]; user?: number }, forumId: number, option: string) => {
    const oid = optionId.get(option);
    if (oid === undefined) return false;
    const settings: number[] = [];
    const add = (r: SourceRow) => {
      if (int(r.forum_id) !== forumId) return;
      const role = int(r.auth_role_id);
      const v = role ? roles.get(role)?.get(oid) : int(r.auth_option_id) === oid ? int(r.auth_setting) : undefined;
      if (v !== undefined) settings.push(v);
    };
    for (const r of groupRows) if (who.groups.includes(int(r.group_id))) add(r);
    if (who.user !== undefined) for (const r of userRows) if (int(r.user_id) === who.user) add(r);
    return settings.includes(1) && !settings.includes(0);
  };
  const usersOn = (forumId: number) => [...new Set(userRows.filter((r) => int(r.forum_id) === forumId).map((r) => int(r.user_id)))];
  return Object.assign(can, { usersOn });
}

const REPORT_REASONS: Record<string, string> = { warez: "illegal content", spam: "spam", off_topic: "off topic", other: "other" };

// ---------------------------------------------------------------------------

export async function importPhpbb(
  db: Db, src: Source, tables: string[], prefix: string, opts: ImportOptions, log: (m: string) => void, started: number,
): Promise<ImportReport> {
  const T = (n: string) => prefix + n;
  const has = (n: string) => tables.includes(T(n));

  const config = new Map<string, string>();
  if (has("config")) for await (const r of src.rows(T("config"))) config.set(str(r.config_name), str(r.config_value));
  const configText = new Map<string, string>();
  if (has("config_text")) for await (const r of src.rows(T("config_text"))) configText.set(str(r.config_name), str(r.config_value));
  const version = config.get("version") ?? "";
  log(`source: ${src.describe}, phpbb ${version || "(version unknown)"}, prefix "${prefix}"`);

  const report = newReport("phpbb", version, prefix, src);
  const fix = fixer(report);
  const text = (s: unknown) => fix(decodeHtml(str(s))).trim();
  refuseOverExisting(db, opts);
  if ((opts.attachmentsDir || opts.boardDir) && !opts.uploadsDir) throw new Error("attachmentsDir and boardDir need uploadsDir");
  if (opts.boardDir && !existsSync(opts.boardDir)) throw new Error(`no such directory: ${opts.boardDir}`);
  const attachmentsDir = opts.attachmentsDir ?? (opts.boardDir ? join(opts.boardDir, config.get("upload_path") || "files") : undefined);
  if (attachmentsDir && !existsSync(attachmentsDir)) throw new Error(`no such directory: ${attachmentsDir}`);

  // --- groups and roles ----------------------------------------------------
  const groupRows = has("groups") ? await collect(src, T("groups")) : [];
  const groupId = (name: string) => int(groupRows.find((g) => str(g.group_name) === name)?.group_id) || null;
  const ADMINS = groupId("ADMINISTRATORS"), GLOBAL_MODS = groupId("GLOBAL_MODERATORS");
  const GUESTS = groupId("GUESTS"), REGISTERED = groupId("REGISTERED"), BOTS = groupId("BOTS");
  const groupRank = new Map(groupRows.map((g) => [int(g.group_id), int(g.group_rank)]));
  /** groups an admin made (not GUESTS, REGISTERED, BOTS… which phpBB fills itself) */
  const ownGroups = groupRows.filter((g) => int(g.group_type) !== GROUP_SPECIAL);
  const memberOf = new Map<number, Set<number>>();
  if (has("user_group")) {
    for await (const r of src.rows(T("user_group"))) {
      if (int(r.user_pending)) continue;
      const uid = int(r.user_id);
      if (!memberOf.has(uid)) memberOf.set(uid, new Set());
      memberOf.get(uid)!.add(int(r.group_id));
    }
  }
  const inGroup = (u: SourceRow, gid: number | null) => gid !== null && (int(u.group_id) === gid || !!memberOf.get(int(u.user_id))?.has(gid));
  const specialRanks = new Map<number, string>();
  if (has("ranks")) for await (const r of src.rows(T("ranks"))) if (int(r.rank_special)) specialRanks.set(int(r.rank_id), str(r.rank_title));
  const websites = new Map<number, string>();
  if (has("profile_fields_data") && (await src.columns(T("profile_fields_data"))).includes("pf_phpbb_website")) {
    for await (const r of src.rows(T("profile_fields_data"))) if (str(r.pf_phpbb_website)) websites.set(int(r.user_id), str(r.pf_phpbb_website));
  }

  // --- first pass over posts: per-user counts and the first visible post of each topic
  log("scanning posts…");
  const exclUsers = new Set(opts.exclude?.users ?? []);
  const exclPosts = new Set(opts.exclude?.posts ?? []);
  /** 3.1+: visibility 0 unapproved, 1 approved, 2 soft-deleted, 3 edited and waiting again; 3.0: approved 0/1 */
  const state = (row: SourceRow, kind: "post" | "topic"): "visible" | "pending" | "deleted" => {
    if (`${kind}_visibility` in row) {
      const v = int(row[`${kind}_visibility`]);
      return v === ITEM_APPROVED ? "visible" : v === ITEM_DELETED ? "deleted" : "pending";
    }
    if (`${kind}_approved` in row) return int(row[`${kind}_approved`]) === 1 ? "visible" : "pending";
    return "visible";
  };
  const userPosts = new Map<number, number>();
  const topicFirst = new Map<number, { id: number; poster: number; uid: string }>();
  for await (const p of src.rows(T("posts"))) {
    const id = int(p.post_id), tid = int(p.topic_id), uid = int(p.poster_id);
    if (state(p, "post") === "visible") userPosts.set(uid, (userPosts.get(uid) ?? 0) + 1);
    const f = topicFirst.get(tid);
    if (!f || id < f.id) topicFirst.set(tid, { id, poster: uid, uid: str(p.bbcode_uid) });
  }

  const topicSubs = has("topics_watch") ? await collect(src, T("topics_watch")) : [];
  const forumSubs = has("forums_watch") ? await collect(src, T("forums_watch")) : [];
  const userSubs = new Map<number, number>();
  for (const s of [...topicSubs, ...forumSubs]) userSubs.set(int(s.user_id), (userSubs.get(int(s.user_id)) ?? 0) + 1);

  // --- bans ----------------------------------------------------------------
  const t0 = now();
  const banRows = has("banlist") ? await collect(src, T("banlist")) : [];
  const activeBan = (b: SourceRow) => !int(b.ban_exclude) && (!int(b.ban_end) || int(b.ban_end) > t0);
  const bannedIds = new Set(banRows.filter(activeBan).map((b) => int(b.ban_userid)).filter(Boolean));
  /** phpBB email bans take * anywhere; mcpBB has exact addresses and whole domains */
  const banEmail = (v: string): string | null => {
    const e = v.trim().toLowerCase();
    if (!e.includes("*")) return e || null;
    const m = /^\*@?([^*@]+\.[^*@]+)$/.exec(e);
    return m ? m[1] : null;
  };
  /** phpBB IP bans: exact or with a trailing * ("192.168.*"); mcpBB keeps prefixes ending in . or : */
  const banIp = (v: string): string | null => {
    const ip = v.trim();
    if (!ip.includes("*")) return ip || null;
    const m = /^([0-9a-f.:]*[.:])\*$/i.exec(ip);
    return m ? m[1] : null;
  };
  const bannedEmails = banRows.filter(activeBan).map((b) => banEmail(str(b.ban_email))).filter((e): e is string => !!e);
  const emailBanned = (email: string) => {
    const e = email.toLowerCase();
    return bannedEmails.some((b) => e === b || (!b.includes("@") && e.endsWith("@" + b)));
  };

  // --- forums: categories, private and locked forums, subforum names -------
  const can = await loadAcl(src, T, has);
  const forumRows = (await collect(src, T("forums"))).sort((a, b) => int(a.left_id) - int(b.left_id));
  const byId = new Map(forumRows.map((f) => [int(f.forum_id), f]));
  const ancestors = (f: SourceRow): SourceRow[] => {
    const out: SourceRow[] = [];
    const seen = new Set<number>();
    for (let p = byId.get(int(f.parent_id)); p && !seen.has(int(p.forum_id)); p = byId.get(int(p.parent_id))) {
      seen.add(int(p.forum_id));
      out.push(p);
    }
    return out;
  };
  const guestCanRead = (fid: number) => !can || (GUESTS !== null && can({ groups: [GUESTS], user: ANONYMOUS }, fid, "f_read"));
  const canPost = (groups: number[], fid: number) => !can || can({ groups }, fid, "f_post") || can({ groups }, fid, "f_reply");
  /** who reads a forum: everyone, members, or the listed groups (admins and global moderators always do) */
  const readers = (fid: number): { access: "public" | "members" | "groups"; groups: number[] } => {
    if (guestCanRead(fid)) return { access: "public", groups: [] };
    if (REGISTERED !== null && can!({ groups: [REGISTERED] }, fid, "f_read")) return { access: "members", groups: [] };
    return { access: "groups", groups: ownGroups.map((g) => int(g.group_id)).filter((g) => can!({ groups: [g] }, fid, "f_read")) };
  };

  // --- users, sorted so the most active account keeps a duplicate email ---
  const userRows = (await collect(src, T("users"))).sort(
    (a, b) => (userPosts.get(int(b.user_id)) ?? 0) - (userPosts.get(int(a.user_id)) ?? 0) || int(a.user_id) - int(b.user_id),
  );
  /** every source name, also of accounts that are not imported (edited_by, quotes, bans) */
  const sourceName = new Map(userRows.map((u) => [int(u.user_id), text(u.username)]));

  log("writing…");
  db.exec("BEGIN IMMEDIATE");
  try {
    if (opts.replace) wipeForum(db);

    // settings
    const setSetting = settingWriter(db, report);
    if (config.get("sitename")) setSetting("board.title", text(config.get("sitename")));
    if (config.get("site_desc")) setSetting("board.description", text(config.get("site_desc")));
    // the Board Announcements extension
    if (config.get("board_announcements_enable") === "1" && configText.get("announcement_text")) {
      const a = fix(phpbbPlain(configText.get("announcement_text")!, configText.get("announcement_uid") ?? ""));
      if (a) setSetting("board.announcement", a);
    }
    if (config.has("require_activation")) setSetting("registration.open", config.get("require_activation") === USER_ACTIVATION_DISABLE ? "0" : "1");

    // categories (phpBB forums of the category type, at any depth)
    const cats = new Set<number>();
    forumRows.forEach((f, i) => {
      if (int(f.forum_type) !== FORUM_CAT) return;
      db.run("INSERT INTO categories (id, name, position) VALUES (?, ?, ?)", int(f.forum_id), text(f.forum_name) || "Category", i);
      cats.add(int(f.forum_id));
      report.categories.imported++;
    });

    // forums: a subforum keeps its parent forum; the category is the nearest category above it
    const forums = new Set<number>();
    const groupForums = new Map<number, number[]>();
    forumRows.forEach((f, i) => {
      const id = int(f.forum_id);
      const type = int(f.forum_type);
      if (type === FORUM_CAT) return;
      if (type !== FORUM_POST) {
        skip(report.forums, "link forum");
        return;
      }
      const name = text(f.forum_name) || `Forum ${id}`;
      const up = ancestors(f);
      const cat = up.find((a) => int(a.forum_type) === FORUM_CAT);
      const parent = up[0] && int(up[0].forum_type) === FORUM_POST && forums.has(int(up[0].forum_id)) ? int(up[0].forum_id) : null;
      const who = readers(id);
      const posters = who.access === "groups" ? who.groups : REGISTERED !== null ? [REGISTERED] : [];
      const locked = int(f.forum_status) === ITEM_LOCKED || (REGISTERED !== null && !posters.some((g) => canPost([g], id)));
      db.run(
        "INSERT INTO forums (id, category_id, parent_id, name, slug, description, position, locked, access) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, cat && cats.has(int(cat.forum_id)) ? int(cat.forum_id) : null, parent, name, slugify(name),
        fix(phpbbPlain(str(f.forum_desc), str(f.forum_desc_uid))), i, locked ? 1 : 0, who.access,
      );
      if (who.access === "groups") {
        groupForums.set(id, who.groups);
        if (!who.groups.length) report.warnings.push(`forum ${id} "${name}" is readable only by admins and moderators`);
      }
      forums.add(id);
      report.forums.imported++;
    });
    const privateForums = [...forums].filter((id) => db.value("SELECT access FROM forums WHERE id = ?", id) !== "public").length;
    if (privateForums) report.warnings.push(`${privateForums} forums are private (members only or for groups); check them under Admin → Forums`);

    // users
    const users = new Set<number>();
    const names = new Set<string>();
    const emails = new Set<string>();
    const inactiveBefore = opts.skipInactiveDays !== undefined ? t0 - opts.skipInactiveDays * 86400 : null;
    let uncheckable = 0;
    for (const u of userRows) {
      const id = int(u.user_id);
      const type = int(u.user_type);
      const registered = int(u.user_regdate);
      const posts = userPosts.get(id) ?? 0;
      if (id === ANONYMOUS || type === USER_IGNORE || inGroup(u, BOTS)) {
        skip(report.users, "guest or bot account");
        continue;
      }
      if (exclUsers.has(id)) {
        skip(report.users, "excluded as spam");
        continue;
      }
      const admin = type === USER_FOUNDER || inGroup(u, ADMINS);
      const moderator = !admin && inGroup(u, GLOBAL_MODS);
      let status = "active";
      if (type === USER_INACTIVE) {
        if (int(u.user_inactive_reason) === INACTIVE_MANUAL) status = "banned";
        else if (int(u.user_inactive_reason) === INACTIVE_REGISTER && !posts && registered < t0 - 3 * 86400) {
          skip(report.users, "never activated");
          continue;
        } else status = "pending";
      }
      if (inactiveBefore !== null && !admin && !moderator && posts === 0 && !userSubs.get(id) && registered < inactiveBefore) {
        skip(report.users, `no posts, registered over ${opts.skipInactiveDays} days ago`);
        continue;
      }
      const { username, email } = uniqueIdentity(report, names, emails, id, sourceName.get(id) || `user${id}`, str(u.user_email).trim() || null);
      if (status === "active" && (bannedIds.has(id) || (email && emailBanned(email)))) status = "banned";
      const rank = int(u.user_rank);
      const title = rank && rank !== groupRank.get(int(u.group_id)) ? text(specialRanks.get(rank)) || null : null;
      const lang = str(u.user_lang).trim().toLowerCase().split(/[_-]/)[0] || null;
      // converters from other boards add user_passwd_salt; some legacy checks also need the login name
      const hash = phpbbHash(str(u.user_password), {
        salt: "user_passwd_salt" in u ? str(u.user_passwd_salt) : null,
        login: str(u.username),
      });
      if (!hash) uncheckable++;
      db.run(
        `INSERT INTO users (id, username, email, email_verified, password_hash, role, status, title, locale,
                            notify_replies, created_at, last_seen_at, admin_note, imported_from)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        id, username, email, status === "pending" ? 0 : 1, hash, admin ? "admin" : moderator ? "moderator" : "member", status, title,
        lang && /^[a-z]{2}$/.test(lang) ? lang : null, "user_notify" in u ? (int(u.user_notify) ? 1 : 0) : 1,
        registered || t0, int(u.user_lastvisit) || null, `phpbb-${version || "?"}`,
      );
      users.add(id);
      report.users.imported++;
      const signature = fix(phpbbToBbcode(str(u.user_sig), str(u.user_sig_bbcode_uid)));
      if (signature.trim()) importSignature(db, report, id, bbcodeToMarkdown(signature));
      const avatar = str(u.user_avatar).trim();
      if (avatar) {
        const kind = str(u.user_avatar_type);
        const upload = kind === "avatar.driver.upload" || kind === String(AVATAR_UPLOAD);
        const gallery = kind === "avatar.driver.local" || kind === String(AVATAR_GALLERY);
        if (!upload && !gallery) skip(report.avatars, "remote or Gravatar picture");
        else if (!opts.boardDir) skip(report.avatars, "board directory not given");
        else if (upload) {
          // stored as <avatar_salt>_<user id>.<ext>; user_avatar holds "<user id>_<time>.<ext>"
          const ext = avatar.split(".").pop()!.toLowerCase();
          importAvatar(db, report, opts.uploadsDir!, id, join(opts.boardDir, config.get("avatar_path") || "images/avatars/upload", `${config.get("avatar_salt") ?? ""}_${id}.${ext}`));
        } else {
          const base = join(opts.boardDir, config.get("avatar_gallery_path") || "images/avatars/gallery");
          const file = join(base, avatar);
          if (file.startsWith(base)) importAvatar(db, report, opts.uploadsDir!, id, file);
          else skip(report.avatars, "file missing");
        }
      }
      const signals = profileSignals({ signature, url: decodeHtml(str(u.user_website) || websites.get(id) || ""), postCount: posts }, { allowDomains: opts.allowDomains });
      if (signals.length) report.userSignals.set(id, signals);
    }
    if (uncheckable) report.warnings.push(`${uncheckable} accounts have a password hash mcpBB cannot check; they need "Forgot password" to sign in`);
    if (report.avatars.skipped["board directory not given"]) {
      report.warnings.push(`${report.avatars.skipped["board directory not given"]} profile pictures were not copied; import again with the board's directory (--board-dir <dir>)`);
    }

    // groups that open private forums, with their imported members
    const userRow = new Map(userRows.map((u) => [int(u.user_id), u]));
    const groupMembersOf = (gid: number) => [...users].filter((uid) => inGroup(userRow.get(uid)!, gid));
    const neededGroups = new Set([...groupForums.values()].flat());
    for (const g of ownGroups) {
      const gid = int(g.group_id);
      if (!neededGroups.has(gid)) continue;
      db.run("INSERT INTO groups (id, name, description, created_at) VALUES (?, ?, ?, ?)",
        gid, uniqueGroupName(db, text(g.group_name) || `Group ${gid}`), fix(phpbbPlain(str(g.group_desc), str(g.group_desc_uid))), t0);
      for (const uid of groupMembersOf(gid)) db.run("INSERT OR IGNORE INTO group_members (group_id, user_id) VALUES (?, ?)", gid, uid);
      report.groups.imported++;
    }
    // members who may read a private forum through their own permission, not a group: one group per such forum
    let nextGroup = Math.max(0, ...groupRows.map((g) => int(g.group_id))) + 1;
    let nevers = 0;
    for (const [fid, gids] of groupForums) {
      for (const gid of gids) db.run("INSERT OR IGNORE INTO forum_groups (forum_id, group_id) VALUES (?, ?)", fid, gid);
      const single: number[] = [];
      for (const uid of can!.usersOn(fid)) {
        const u = userRow.get(uid);
        if (!u || !users.has(uid)) continue;
        const groups = [int(u.group_id), ...(memberOf.get(uid) ?? [])];
        const viaGroup = gids.some((g) => groups.includes(g));
        const reads = can!({ groups, user: uid }, fid, "f_read");
        if (reads && !viaGroup) single.push(uid);
        if (!reads && viaGroup) nevers++;
      }
      if (single.length) {
        const gid = nextGroup++;
        const forumName = db.value<string>("SELECT name FROM forums WHERE id = ?", fid) ?? String(fid);
        db.run("INSERT INTO groups (id, name, description, created_at) VALUES (?, ?, ?, ?)", gid, uniqueGroupName(db, `${forumName} (readers)`),
          `Members who could read "${forumName}" through their own permission in phpBB`, t0);
        for (const uid of single) db.run("INSERT OR IGNORE INTO group_members (group_id, user_id) VALUES (?, ?)", gid, uid);
        db.run("INSERT INTO forum_groups (forum_id, group_id) VALUES (?, ?)", fid, gid);
        report.groups.imported++;
      }
    }
    if (nevers) report.warnings.push(`${nevers} members were denied a private forum in phpBB (NEVER) although their group may read it; in mcpBB the group lets them in`);

    // moderators of single forums (board-wide moderators and admins have their role already)
    if (has("moderator_cache")) {
      for await (const m of src.rows(T("moderator_cache"))) {
        const fid = int(m.forum_id), uid = int(m.user_id), gid = int(m.group_id);
        if (!forums.has(fid)) {
          skip(report.forumModerators, "forum not imported");
          continue;
        }
        for (const id of uid ? [uid] : groupMembersOf(gid)) {
          if (!users.has(id)) {
            skip(report.forumModerators, "user not imported");
            continue;
          }
          if (db.value("SELECT role FROM users WHERE id = ?", id) !== "member") continue;
          if (db.run("INSERT OR IGNORE INTO forum_moderators (forum_id, user_id) VALUES (?, ?)", fid, id).changes) report.forumModerators.imported++;
        }
      }
    }

    // topics; phpBB 3.0 keeps global announcements in no forum: they go to the first public forum
    const topics = new Map<number, { subject: string; firstPost: number; status: string }>();
    const homeForum = [...forums].find((id) => db.value("SELECT access FROM forums WHERE id = ?", id) === "public") ?? [...forums][0];
    let shadows = 0, globals = 0;
    const pollTopics: SourceRow[] = [];
    const held = { visible: 0, pendingTopics: 0, deletedTopics: 0, pendingPosts: 0, deletedPosts: 0 };
    for await (const t of src.rows(T("topics"))) {
      const id = int(t.topic_id);
      if (int(t.topic_status) === ITEM_MOVED || int(t.topic_moved_id)) {
        shadows++;
        skip(report.topics, "redirect left after a move");
        continue;
      }
      let forumId = int(t.forum_id);
      if (!forumId && int(t.topic_type) === POST_GLOBAL && homeForum) {
        forumId = homeForum;
        globals++;
      }
      if (!forums.has(forumId)) {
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
      const subject = text(t.topic_title) || "(no subject)";
      const status = state(t, "topic");
      const type = int(t.topic_type);
      db.run(
        `INSERT INTO topics (id, forum_id, subject, slug, user_id, author_name, created_at, num_views, closed, sticky, status)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
        id, forumId, subject, slugify(subject), text(t.topic_first_poster_name) || "Guest", int(t.topic_time), int(t.topic_views),
        int(t.topic_status) === ITEM_LOCKED ? 1 : 0, type === POST_GLOBAL ? 2 : type > POST_NORMAL ? 1 : 0, status,
      );
      topics.set(id, { subject, firstPost: first.id, status });
      if (str(t.poll_title).trim()) pollTopics.push(t);
      report.topics.imported++;
      held[status === "deleted" ? "deletedTopics" : status === "pending" ? "pendingTopics" : "visible"]++;
    }
    if (shadows) log(`skipped ${shadows} moved-topic redirects`);
    if (globals) report.warnings.push(`${globals} global announcements of phpBB 3.0 were put into forum ${homeForum} and show at the top of every forum`);

    // posts
    log("converting posts…");
    const posts = new Set<number>();
    for await (const p of src.rows(T("posts"))) {
      const id = int(p.post_id), tid = int(p.topic_id), uid = int(p.poster_id);
      const topic = topics.get(tid);
      if (!topic) {
        skip(report.posts, "topic not imported");
        continue;
      }
      if (exclPosts.has(id) || exclUsers.has(uid)) {
        skip(report.posts, "excluded as spam");
        continue;
      }
      const body = bbcodeToMarkdown(fix(phpbbToBbcode(str(p.post_text), str(p.bbcode_uid))));
      const author = (uid !== ANONYMOUS && sourceName.get(uid)) || text(p.post_username) || "Guest";
      const editor = int(p.post_edit_user);
      // posts of a deleted topic are deleted with it
      const status = topic.status === "deleted" ? "deleted" : state(p, "post");
      db.run(
        `INSERT INTO posts (id, topic_id, user_id, author_name, body, html, created_at, edited_at, edited_by, status, via, ip)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'import', ?)`,
        id, tid, users.has(uid) ? uid : null, author, body, renderMarkdown(body),
        int(p.post_time), int(p.post_edit_time) || null, editor ? sourceName.get(editor) ?? null : null, status,
        status === "pending" ? str(p.poster_ip) || null : null,
      );
      if (status === "visible" && topic.status === "visible") {
        db.run("INSERT INTO posts_fts (rowid, subject, body) VALUES (?, ?, ?)", id, topic.firstPost === id ? topic.subject : "", plainText(body));
      }
      posts.add(id);
      report.posts.imported++;
      held[status === "deleted" ? "deletedPosts" : status === "pending" ? "pendingPosts" : "visible"]++;
    }

    if (held.pendingPosts) report.warnings.push(`${held.pendingPosts} unapproved posts (${held.pendingTopics} of them new topics) wait in the moderation queue`);
    if (held.deletedPosts) report.warnings.push(`${held.deletedPosts} soft-deleted posts (in ${held.deletedTopics} deleted topics and elsewhere) were imported as deleted; moderators can restore them`);

    recountAll(db);
    db.exec(`
      UPDATE topics SET user_id = (SELECT user_id FROM posts WHERE posts.id = topics.first_post_id);
      UPDATE users SET trusted = 1 WHERE EXISTS (SELECT 1 FROM posts p WHERE p.user_id = users.id AND p.status = 'visible');
    `);

    // polls (options are numbered per topic in phpBB)
    if (pollTopics.length) {
      const options = new Map<number, SourceRow[]>();
      if (has("poll_options")) {
        for await (const o of src.rows(T("poll_options"))) {
          const tid = int(o.topic_id);
          if (!topics.has(tid)) continue;
          options.set(tid, [...(options.get(tid) ?? []), o]);
        }
      }
      const optionId = new Map<string, number>();
      for (const t of pollTopics) {
        const tid = int(t.topic_id);
        const uid = topicFirst.get(tid)?.uid ?? "";
        const opts = (options.get(tid) ?? []).sort((a, b) => int(a.poll_option_id) - int(b.poll_option_id));
        if (opts.length < 2) {
          skip(report.polls, "fewer than two options");
          continue;
        }
        const start = int(t.poll_start) || int(t.topic_time), length = int(t.poll_length);
        db.run("INSERT INTO polls (topic_id, question, max_choices, ends_at, allow_change, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          tid, fix(phpbbPlain(str(t.poll_title), uid)).slice(0, 255) || "?", Math.max(1, Math.min(int(t.poll_max_options) || 1, opts.length)),
          length ? start + length : null, int(t.poll_vote_change) ? 1 : 0, start);
        opts.forEach((o, i) => {
          const id = db.run("INSERT INTO poll_options (topic_id, position, text, votes) VALUES (?, ?, ?, ?)",
            tid, i, fix(phpbbPlain(str(o.poll_option_text), uid)).slice(0, 200) || "?", int(o.poll_option_total)).lastInsertRowid;
          optionId.set(`${tid}:${int(o.poll_option_id)}`, id);
        });
        report.polls.imported++;
      }
      if (has("poll_votes")) {
        for await (const v of src.rows(T("poll_votes"))) {
          const tid = int(v.topic_id), uid = int(v.vote_user_id);
          const oid = optionId.get(`${tid}:${int(v.poll_option_id)}`);
          if (oid && users.has(uid)) db.run("INSERT OR IGNORE INTO poll_votes (topic_id, option_id, user_id, created_at) VALUES (?, ?, ?, ?)", tid, oid, uid, t0);
        }
      }
    }

    // private messages: one row per message, a recipient row per member who got it
    if (has("privmsgs") && has("privmsgs_to")) {
      log("private messages…");
      const copies = new Map<number, SourceRow[]>();
      for await (const r of src.rows(T("privmsgs_to"))) copies.set(int(r.msg_id), [...(copies.get(int(r.msg_id)) ?? []), r]);
      const rows = (await collect(src, T("privmsgs"))).sort((a, b) => int(a.msg_id) - int(b.msg_id));
      const imported = new Set<number>();
      for (const m of rows) {
        const id = int(m.msg_id), from = int(m.author_id);
        if (exclUsers.has(from)) {
          skip(report.messages, "excluded as spam");
          continue;
        }
        const mine = copies.get(id) ?? [];
        const recipients = mine.filter((r) => int(r.user_id) !== from && users.has(int(r.user_id)));
        const senderKeeps = users.has(from) && mine.some((r) => int(r.user_id) === from && !int(r.pm_deleted));
        if (!recipients.some((r) => !int(r.pm_deleted)) && !senderKeeps) {
          skip(report.messages, "deleted by everyone or nobody imported");
          continue;
        }
        const body = bbcodeToMarkdown(fix(phpbbToBbcode(str(m.message_text), str(m.bbcode_uid))));
        const root = int(m.root_level);
        db.run(
          "INSERT INTO messages (id, thread_id, sender_id, sender_name, subject, body, html, created_at, sender_deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          id, root && imported.has(root) ? root : id, users.has(from) ? from : null, sourceName.get(from) || "Guest",
          text(m.message_subject).slice(0, 120) || "(no subject)", body, renderMarkdown(body), int(m.message_time), senderKeeps ? 0 : 1,
        );
        for (const r of recipients) {
          db.run("INSERT OR IGNORE INTO message_recipients (message_id, user_id, read_at, deleted) VALUES (?, ?, ?, ?)",
            id, int(r.user_id), int(r.pm_unread) ? null : int(m.message_time), int(r.pm_deleted) ? 1 : 0);
        }
        imported.add(id);
        report.messages.imported++;
      }
    }

    // attachments
    if (attachmentsDir && has("attachments")) {
      log("copying attachments…");
      const allowed = opts.uploadTypes ?? Object.keys(EXT);
      for await (const a of src.rows(T("attachments"))) {
        const pid = int(a.post_msg_id);
        if (int(a.in_message) || int(a.is_orphan)) {
          skip(report.attachments, int(a.in_message) ? "private message" : "never attached to a post");
          continue;
        }
        if (!posts.has(pid)) {
          skip(report.attachments, "post not imported");
          continue;
        }
        const file = join(attachmentsDir, basename(str(a.physical_filename)));
        if (!str(a.physical_filename) || !existsSync(file)) {
          skip(report.attachments, "file missing");
          continue;
        }
        const bytes = readFileSync(file);
        const mime = sniffMime(bytes);
        if (!mime || !allowed.includes(mime)) {
          skip(report.attachments, "file type not allowed");
          continue;
        }
        const ext = EXT[mime];
        const stored = `phpbb/${int(a.attach_id)}.${ext}`;
        mkdirSync(join(opts.uploadsDir!, "phpbb"), { recursive: true });
        writeFileSync(join(opts.uploadsDir!, stored), bytes);
        const owner = int(a.poster_id);
        db.run(
          "INSERT INTO attachments (post_id, user_id, filename, stored_name, mime, size, is_image, downloads, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          pid, users.has(owner) ? owner : null, cleanFilename(text(a.real_filename), ext), stored, mime, bytes.length,
          mime.startsWith("image/") ? 1 : 0, int(a.download_count), int(a.filetime) || t0,
        );
        report.attachments.imported++;
      }
    } else if (has("attachments")) {
      let n = 0;
      for await (const a of src.rows(T("attachments"))) if (!int(a.in_message) && !int(a.is_orphan) && posts.has(int(a.post_msg_id))) n++;
      if (n) report.warnings.push(`${n} attachments were not copied; import again with the board's directory (--board-dir <dir>)`);
    }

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

    // bans: each phpBB entry bans one user, address or IP
    for (const b of banRows) {
      if (int(b.ban_exclude)) {
        skip(report.bans, "exception (never-ban entry)");
        continue;
      }
      if (int(b.ban_end) && int(b.ban_end) <= t0) {
        skip(report.bans, "expired");
        continue;
      }
      let entry: [string, string | null] | null = null;
      if (int(b.ban_userid)) entry = ["username", sourceName.get(int(b.ban_userid)) ?? null];
      else if (str(b.ban_email).trim()) entry = ["email", banEmail(str(b.ban_email))];
      else if (str(b.ban_ip).trim()) entry = ["ip", banIp(str(b.ban_ip))];
      if (!entry || !entry[1]) {
        skip(report.bans, entry && entry[0] !== "username" ? "wildcard pattern mcpBB cannot express" : "banned user not found");
        continue;
      }
      db.run(
        "INSERT INTO bans (kind, value, reason, expires_at, created_at, created_by) VALUES (?, ?, ?, ?, ?, NULL)",
        entry[0], entry[1], text(b.ban_reason) || null, int(b.ban_end) || null, int(b.ban_start) || t0,
      );
      report.bans.imported++;
    }

    // reports
    if (has("reports")) {
      const reasons = new Map<number, string>();
      if (has("reports_reasons")) {
        for await (const r of src.rows(T("reports_reasons"))) {
          const title = str(r.reason_title);
          reasons.set(int(r.reason_id), REPORT_REASONS[title.toLowerCase()] ?? text(title).replace(/_/g, " "));
        }
      }
      for await (const r of src.rows(T("reports"))) {
        const pid = int(r.post_id);
        if (int(r.pm_id)) {
          skip(report.reports, "private message");
          continue;
        }
        if (!posts.has(pid)) {
          skip(report.reports, "post not imported");
          continue;
        }
        const message = text(r.report_text);
        // spammers used the report form as a free posting box
        if (looksLikeSpamText(message, { allowDomains: opts.allowDomains })) {
          skip(report.reports, "spam in the report text");
          continue;
        }
        const reason = reasons.get(int(r.reason_id));
        const by = int(r.user_id);
        db.run(
          "INSERT INTO reports (id, post_id, user_id, reason, created_at, resolved_at, resolved_by) VALUES (?, ?, ?, ?, ?, ?, NULL)",
          int(r.report_id), pid, users.has(by) ? by : null,
          [reason, message].filter(Boolean).join(": ") || "(no reason given)", int(r.report_time), int(r.report_closed) ? int(r.report_time) : null,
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

/** A group name not taken yet (names are unique, case-insensitive). */
function uniqueGroupName(db: Db, name: string): string {
  const base = name.slice(0, 55);
  let n = base;
  for (let i = 2; db.get("SELECT 1 FROM groups WHERE name = ?", n); i++) n = `${base} ${i}`;
  return n;
}

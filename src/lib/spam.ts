/**
 * Spam audit: explainable heuristics that flag users and posts for a human
 * to review. Nothing is deleted here until a moderator marks a candidate as
 * spam and applySpamDecisions() runs.
 *
 * Every signal adds points and a reason a moderator can read; a candidate is
 * stored when the total reaches the threshold. Scores are capped at 100.
 */
import type { Db } from "../db/index.js";
import { now } from "../db/index.js";
import { plainText } from "./markdown.js";

export const POST_THRESHOLD = 30;
export const USER_THRESHOLD = 30;

/** Hosts commonly linked from technical/academic discussions. Subdomains match too. */
export const DEFAULT_ALLOWED_DOMAINS = [
  // scholarly
  "doi.org", "dx.doi.org", "researchgate.net", "academia.edu", "scholar.google.com", "sciencedirect.com",
  "springer.com", "wiley.com", "tandfonline.com", "mdpi.com", "ieee.org", "acm.org", "asce.org",
  "ascelibrary.org", "arxiv.org", "ssrn.com", "semanticscholar.org", "scopus.com", "jstor.org", "sagepub.com",
  "iop.org", "nature.com", "elsevier.com", "icevirtuallibrary.com", "concrete.org", "fib-international.org",
  "hindawi.com", "frontiersin.org", "plos.org", "wikipedia.org", "wikimedia.org",
  // code and Q&A
  "github.com", "githubusercontent.com", "gitlab.com", "bitbucket.org", "stackoverflow.com", "stackexchange.com",
  // file and media sharing
  "drive.google.com", "docs.google.com", "photos.google.com", "photos.app.goo.gl", "youtube.com", "youtu.be",
  "vimeo.com", "dropbox.com", "dropboxusercontent.com", "onedrive.live.com", "1drv.ms", "sharepoint.com",
  "wetransfer.com", "we.tl", "imgur.com", "box.com", "mega.nz", "postimg.org", "postimg.cc", "postimages.org",
  "imageshack.us", "imageshack.com", "tinypic.com", "flickr.com", "ibb.co", "imgbb.com", "photobucket.com",
  "els-cdn.com", "sites.google.com", "mediafire.com", "sendspace.com", "uloz.to", "ulozto.cz", "ulozto.net",
  "transfernow.net", "filemail.com", "swisstransfer.com", "ge.tt", "box.net",
];

/** Google services on any country domain (books.google.gr, scholar.google.de, …). */
const GOOGLE_HOST = /(^|\.)google\.(com?\.)?[a-z]{2,3}$/i;

const ACADEMIC_HOST = /(\.edu|\.gov|\.ac\.[a-z]{2}|\.edu\.[a-z]{2}|\.gov\.[a-z]{2})$|(^|[.-])(uni|univ|university|universit[a-z]*|universidad|polimi|polito|epfl|ethz|tudelft|cvut|vutbr|vsb|tum|kit|rwth)([.-]|$)/i;

interface Keyword {
  label: string;
  re: RegExp;
  points: number;
}

/** Phrase patterns, matched case-insensitively against post text and link text. */
export const SPAM_KEYWORDS: Keyword[] = [
  { label: "pharma", points: 30, re: /\b(viagra|cialis|levitra|kamagra|tramadol|xanax|valium|phentermine|online pharmacy|diet pills|weight loss pills?)\b/i },
  { label: "gambling", points: 30, re: /\b(casinos?|online poker|sports betting|bet365|gambling|roulette|jackpots?)\b/i },
  { label: "loans", points: 30, re: /\b(payday loans?|cash loans?|personal loans?|loan lenders?|credit repair|debt relief|mortgage rates?|tax refund)\b/i },
  { label: "essay writing", points: 30, re: /\b(essay (writing|writer|writers|service|services|help)|write my (essay|paper|assignment)|dissertation (writing|service)s?|assignment help|homework help|term papers? for sale)\b/i },
  { label: "fashion and replicas", points: 30, re: /\b(replica (watch|watches|bags?|handbags?)|louis vuitton|michael kors|ugg boots?|nike (outlet|air|shoes|store)|outlet (store|online|sale)|tiffany (uk|jewelry|outlet)|rolex|cheap jerseys?)\b/i },
  { label: "adult", points: 30, re: /\b(escorts?|escort service|porn|xxx (videos?|movies|porn)|sex (chat|cams?)|camgirls?|adult (videos?|sites?|dating)|hookup)\b/i },
  { label: "crypto and trading", points: 25, re: /\b(bitcoin|crypto ?currency|crypto (trading|exchange|wallet|signals)|forex|binary options|nft drop|airdrop|cash ?back rebates?)\b/i },
  { label: "account and VPN selling", points: 30, re: /\b(buy [\w-]+(?: [\w-]+){0,4} (vpn|accounts?|followers|likes|reviews)|vpn accounts?|cheap vpn|anyconnect vpn account|aged accounts?)\b/i },
  { label: "SEO and marketing", points: 30, re: /\b(seo (services?|agency|company|expert|packages?)|backlinks?|link building|digital marketing (agency|services?)|web design (company|agency|services?)|guest posts?|social media marketing)\b/i },
  { label: "home services and real estate", points: 25, re: /\b(real estate|homes? for sale|rental homes?|turnkey rental|locksmiths?|carpet cleaning|packers and movers|roofing (company|contractors?)|plumbing services?)\b/i },
  { label: "support scam", points: 30, re: /\b(customer (care|support) (number|phone)|helpline number|toll[- ]free (number)?|tech support number|antivirus support|printer support)\b/i },
  { label: "shopping phrases", points: 10, re: /\b(buy now|order now|free shipping|coupon codes?|promo codes?|discount codes?|best price|lowest price)\b/i },
];

/** Commercial words inside link hosts/paths (no word boundaries there). */
const URL_KEYWORDS = /(nike|outlet|casino|viagra|cialis|payday|loans?|essay|replica|escort|porn|bitcoin|crypto|forex|seo-|backlink|vpn|tiffany|handbag|jersey|pharma|pills|betting|realestate|homesforsale|rental|canvas-?print|tocanvas|ugg|louisvuitton|kors)/i;

/** Cheap TLDs that show up mostly in spam links. */
const SPAM_TLDS = /\.(bid|cam|xyz|top|club|online|site|icu|buzz|mobi|loan|win|click|link|work|shop|store|live|fun|space|website|pw|tk|ml|ga|cf|gq|cyou|rest|monster)$/i;

/** Link texts that say nothing about the target, used by real people. */
const GENERIC_LINK_TEXT = /\b(here|link|this|website|site|source|page|download|pictures?|images?|photos?|files?|videos?|papers?|articles?|pdf|models?|attachments?|screenshots?|figures?|drawings?)\b/i;

export interface SpamOptions {
  /** extra allowed hosts (e.g. the board's own host) */
  allowDomains?: string[];
}

export interface Score {
  score: number;
  reasons: string[];
}

export interface Link {
  text: string | null;
  url: string;
  host: string;
}

/** Links in Markdown (or plain text): [text](url), <url> and bare URLs. */
export function extractLinks(src: string): Link[] {
  const out: Link[] = [];
  const seen = new Set<string>();
  const add = (text: string | null, url: string) => {
    let host = "";
    try {
      const u = new URL(/^www\./i.test(url) ? "http://" + url : url);
      if (!/^(https?|ftp):$/.test(u.protocol)) return;
      host = u.hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      return;
    }
    const key = (text ?? "") + "\0" + url;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ text, url, host });
  };
  let rest = src.replace(/\[((?:[^\]\\]|\\.)*)\]\(<?([^)\s>]+)>?\)/g, (_, text: string, url: string) => {
    add(text.replace(/\\(.)/g, "$1"), url);
    return " ";
  });
  rest = rest.replace(/<((?:https?|ftp):\/\/[^>\s]+)>/gi, (_, url: string) => {
    add(null, url);
    return " ";
  });
  for (const m of rest.matchAll(/\b(?:https?|ftp):\/\/[^\s<>\[\]()"]+|\bwww\.[a-z0-9-]+\.[a-z]{2,}[^\s<>\[\]()"]*/gi)) {
    add(null, m[0].replace(/[.,;:!?)]+$/, ""));
  }
  return out;
}

export function isAllowedHost(host: string, opts: SpamOptions = {}): boolean {
  const h = host.toLowerCase().replace(/^www\./, "");
  const list = [...DEFAULT_ALLOWED_DOMAINS, ...(opts.allowDomains ?? []).map((d) => d.toLowerCase().replace(/^www\./, ""))];
  if (list.some((d) => h === d || h.endsWith("." + d))) return true;
  return ACADEMIC_HOST.test(h) || GOOGLE_HOST.test(h);
}

export function keywordHits(text: string): Keyword[] {
  return SPAM_KEYWORDS.filter((k) => k.re.test(text));
}

const finish = (score: number, reasons: string[]): Score => ({ score: Math.min(100, Math.round(score)), reasons });

export interface PostInput {
  /** Markdown body */
  body: string;
  subject?: string | null;
  authorPosts: number;
  /** posts by admins and moderators are never flagged */
  authorRole?: string | null;
  authorBanned?: boolean;
  reported?: boolean;
}

export function scorePost(p: PostInput, opts: SpamOptions = {}): Score {
  let score = 0;
  const reasons: string[] = [];
  if (p.authorRole === "admin" || p.authorRole === "moderator") return finish(0, []);
  const links = extractLinks(p.body);
  const external = links.filter((l) => !isAllowedHost(l.host, opts));
  const hosts = [...new Set(external.map((l) => l.host))];

  if (hosts.length) {
    score += Math.min(40, 15 * hosts.length);
    reasons.push(`links to ${hosts.slice(0, 5).join(", ")}${hosts.length > 5 ? ` (+${hosts.length - 5} more)` : ""}`);
    if (external.length >= 4) {
      score += 10;
      reasons.push(`${external.length} external links`);
    }
  }

  const text = `${p.subject ?? ""}\n${plainText(p.body)}`;
  let kw = 0;
  for (const k of keywordHits(text)) {
    if (kw >= 50) break;
    kw += k.points;
    reasons.push(`spam phrases (${k.label}: "${text.match(k.re)![0]}")`);
  }
  score += Math.min(50, kw);

  const urlKw = [...new Set(external.map((l) => l.url.match(URL_KEYWORDS)?.[0]?.toLowerCase()).filter(Boolean))];
  if (urlKw.length) {
    score += 20;
    reasons.push(`commercial words in link URLs (${urlKw.join(", ")})`);
  }

  const seo = external.filter((l) => l.text && l.text !== l.url && (keywordHits(l.text).length || URL_KEYWORDS.test(l.text)));
  if (seo.length) {
    score += 40;
    reasons.push(`SEO-style link text ("${seo[0].text}")`);
  }

  // New accounts dropping a keyword link into otherwise plausible text
  const anchors = external.filter((l) => l.text && !/^(https?:\/\/|ftp:\/\/|www\.)/i.test(l.text.trim()) && !GENERIC_LINK_TEXT.test(l.text.trim()));
  if (anchors.length && p.authorPosts <= 2 && !seo.length) {
    score += 20;
    reasons.push(`keyword link from a new account ("${anchors[0].text}")`);
  }
  const cheap = [...new Set(external.map((l) => l.host).filter((h) => SPAM_TLDS.test(h)))];
  if (cheap.length) {
    score += 15;
    reasons.push(`links to cheap spam-prone domains (${cheap.join(", ")})`);
  }

  // A link disguised as a quote attribution: "> **[someone wrote:](https://shop…)**"
  if (/^>.*\[[^\]]*\bwrote\b[^\]]*\]\((?!\/)[^)]+\)/im.test(p.body)) {
    score += 50;
    reasons.push("link hidden in a quote attribution");
  }

  if (hosts.length) {
    const words = plainText(p.body.replace(/\]\([^)]*\)/g, "]").replace(/<[^>]+>/g, " ")).replace(/\b(?:https?|ftp):\/\/\S+/g, "").trim();
    if (words.length < 40 && p.authorPosts <= 5) {
      score += 20;
      reasons.push("almost nothing but links");
    }
    if (p.authorPosts <= 2) {
      score += 10;
      reasons.push(`author has ${p.authorPosts} post${p.authorPosts === 1 ? "" : "s"}`);
    }
  }

  if (p.authorBanned) {
    score += 15;
    reasons.push("author is banned");
  }
  if (p.reported) {
    score += 20;
    reasons.push("reported by a user");
  }
  return finish(score, reasons);
}

export type Signal = string | { reason: string; weight: number };

export interface UserInput {
  username: string;
  title?: string | null;
  banned?: boolean;
  postCount: number;
  /** scores of the user's posts */
  postScores: number[];
  /** signals from the source only (signature, profile website); a plain string weighs 40 */
  extra?: Signal[];
}

export function scoreUser(u: UserInput, opts: SpamOptions = {}): Score {
  let score = 0;
  const reasons: string[] = [];
  for (const s of u.extra ?? []) {
    const { reason, weight } = typeof s === "string" ? { reason: s, weight: 40 } : s;
    score += weight;
    reasons.push(reason);
  }
  const flagged = u.postScores.filter((s) => s >= POST_THRESHOLD).length;
  if (u.postCount > 0 && flagged === u.postCount) {
    score += 50;
    reasons.push(u.postCount === 1 ? "their only post looks like spam" : `all ${u.postCount} posts look like spam`);
  } else if (flagged > 0) {
    score += 10;
    reasons.push(`${flagged} of ${u.postCount} posts look like spam`);
  }
  const name = u.username.replace(/[._-]+/g, " ");
  const nameHits = keywordHits(name);
  if (nameHits.length || URL_KEYWORDS.test(u.username) || /\b(recovery|freeware|download|crack|keygen|report\d+)\b/i.test(name)) {
    score += 30;
    reasons.push(`commercial username ("${u.username}")`);
  }
  if (u.title) {
    const t = u.title;
    if (extractLinks(t).some((l) => !isAllowedHost(l.host, opts)) || keywordHits(t).length) {
      score += 30;
      reasons.push(`spam in custom title ("${t}")`);
    }
  }
  if (u.banned) {
    score += 20;
    reasons.push("banned");
    if (u.postCount === 0) {
      score += 20;
      reasons.push("never posted");
    }
  }
  return finish(score, reasons);
}

/** Signals for a user's signature / website fields from an old forum (not imported themselves). */
export function profileSignals(fields: { signature?: string | null; url?: string | null; postCount: number }, opts: SpamOptions = {}): Signal[] {
  const out: Signal[] = [];
  const sig = fields.signature ?? "";
  if (sig.trim()) {
    const ext = extractLinks(sig.replace(/\[url=([^\]]+)\]/gi, " $1 ").replace(/\[\/?url\]/gi, " ")).filter((l) => !isAllowedHost(l.host, opts));
    const kw = keywordHits(sig);
    if (ext.length || kw.length) {
      const what = [...new Set(ext.map((l) => l.host))].slice(0, 3).join(", ");
      out.push({ reason: `spam signature${what ? ` (links to ${what})` : ""}${kw.length ? ` (${kw.map((k) => k.label).join(", ")})` : ""}`, weight: 45 });
    }
  }
  const url = (fields.url ?? "").trim();
  if (url && url !== "http://") {
    const host = extractLinks(url)[0]?.host;
    if (host && !isAllowedHost(host, opts)) {
      if (URL_KEYWORDS.test(url)) out.push({ reason: `commercial profile website (${host})`, weight: 40 });
      else if (fields.postCount <= 2) out.push({ reason: `profile website ${host}, ${fields.postCount} post${fields.postCount === 1 ? "" : "s"}`, weight: 20 });
    }
  }
  return out;
}

/** Joins an open transaction (e.g. the importer's) instead of starting a nested one. */
function inTx<T>(db: Db, fn: () => T): T {
  return (db.raw as { isTransaction?: boolean }).isTransaction ? fn() : db.tx(fn);
}

/** True when a short free text (report reason, profile field) carries links or spam phrases. */
export function looksLikeSpamText(text: string, opts: SpamOptions = {}): boolean {
  if (!text.trim()) return false;
  if (extractLinks(text.replace(/\[url=([^\]]+)\]/gi, " $1 ").replace(/\[\/?url\]/gi, " ")).some((l) => !isAllowedHost(l.host, opts))) return true;
  return keywordHits(text).some((k) => k.points >= 25);
}

function allowedFromSettings(db: Db): string[] {
  const v = db.value<string>("SELECT value FROM settings WHERE key = 'spam.allow_domains'");
  return v ? v.split(/[\s,]+/).filter(Boolean) : [];
}

/**
 * Scores every user and post and refreshes spam_candidates. Existing
 * decisions are kept; undecided candidates that no longer reach the
 * threshold are removed.
 */
export function spamAudit(db: Db, extraSignals?: Map<number, Signal[]>, opts: SpamOptions = {}): { users: number; posts: number } {
  const o: SpamOptions = { allowDomains: [...(opts.allowDomains ?? []), ...allowedFromSettings(db)] };
  return inTx(db, () => {
    const reported = new Set(db.all<{ post_id: number }>("SELECT DISTINCT post_id FROM reports").map((r) => r.post_id));
    const users = new Map(
      db.all<{ id: number; username: string; title: string | null; status: string; role: string }>("SELECT id, username, title, status, role FROM users").map((u) => [u.id, u]),
    );
    const postCount = new Map(db.all<{ user_id: number; n: number }>("SELECT user_id, COUNT(*) AS n FROM posts WHERE user_id IS NOT NULL GROUP BY user_id").map((r) => [r.user_id, r.n]));
    const postScores = new Map<number, number[]>();
    const keep = { user: new Set<number>(), post: new Set<number>() };

    const upsert = (kind: "user" | "post", id: number, s: Score) => {
      db.run(
        `INSERT INTO spam_candidates (kind, target_id, score, reasons) VALUES (?, ?, ?, ?)
         ON CONFLICT(kind, target_id) DO UPDATE SET score = excluded.score, reasons = excluded.reasons`,
        kind, id, s.score, JSON.stringify(s.reasons),
      );
      keep[kind].add(id);
    };

    let posts = 0;
    for (const p of db.all<{ id: number; user_id: number | null; body: string; subject: string; first: number }>(
      `SELECT p.id, p.user_id, p.body, t.subject, (t.first_post_id = p.id) AS first
         FROM posts p JOIN topics t ON t.id = p.topic_id WHERE p.status <> 'deleted'`,
    )) {
      const author = p.user_id != null ? users.get(p.user_id) : undefined;
      const s = scorePost(
        {
          body: p.body,
          subject: p.first ? p.subject : null,
          authorPosts: p.user_id != null ? postCount.get(p.user_id) ?? 0 : 0,
          authorBanned: author?.status === "banned",
          authorRole: author?.role,
          reported: reported.has(p.id),
        },
        o,
      );
      if (p.user_id != null) {
        const arr = postScores.get(p.user_id) ?? [];
        arr.push(s.score);
        postScores.set(p.user_id, arr);
      }
      if (s.score >= POST_THRESHOLD) {
        upsert("post", p.id, s);
        posts++;
      }
    }

    let flaggedUsers = 0;
    for (const u of users.values()) {
      if (u.role === "admin" || u.role === "moderator") continue;
      const s = scoreUser(
        {
          username: u.username,
          title: u.title,
          banned: u.status === "banned",
          postCount: postCount.get(u.id) ?? 0,
          postScores: postScores.get(u.id) ?? [],
          extra: extraSignals?.get(u.id),
        },
        o,
      );
      if (s.score >= USER_THRESHOLD) {
        upsert("user", u.id, s);
        flaggedUsers++;
      }
    }

    // drop stale undecided candidates
    for (const kind of ["user", "post"] as const) {
      for (const r of db.all<{ target_id: number }>("SELECT target_id FROM spam_candidates WHERE kind = ? AND decision IS NULL", kind)) {
        if (!keep[kind].has(r.target_id)) db.run("DELETE FROM spam_candidates WHERE kind = ? AND target_id = ?", kind, r.target_id);
      }
    }
    return { users: flaggedUsers, posts };
  });
}

/** IDs marked as spam, e.g. to pass as `exclude` to a re-import. */
export function exportDecisions(db: Db): { users: number[]; posts: number[] } {
  const ids = (kind: string) =>
    db.all<{ target_id: number }>("SELECT target_id FROM spam_candidates WHERE kind = ? AND decision = 'spam' ORDER BY target_id", kind).map((r) => r.target_id);
  return { users: ids("user"), posts: ids("post") };
}

/**
 * Recomputes topic, forum and user counters from visible posts.
 * Set-based; cheap enough to run after bulk changes.
 */
export function recountAll(db: Db): void {
  inTx(db, () => {
    db.exec(`
      UPDATE topics SET
        -- the first post that still exists; a topic waiting for approval starts with a pending post
        first_post_id = COALESCE((SELECT MIN(id) FROM posts p WHERE p.topic_id = topics.id AND p.status IN ('visible', 'pending')),
                                 (SELECT MIN(id) FROM posts p WHERE p.topic_id = topics.id)),
        last_post_id  = (SELECT MAX(id) FROM posts p WHERE p.topic_id = topics.id AND p.status = 'visible'),
        num_replies   = MAX(0, (SELECT COUNT(*) FROM posts p WHERE p.topic_id = topics.id AND p.status = 'visible') - 1);
      UPDATE topics SET
        last_post_at = COALESCE((SELECT created_at FROM posts WHERE id = topics.last_post_id), created_at),
        last_poster  = COALESCE((SELECT author_name FROM posts WHERE id = topics.last_post_id), author_name);
      UPDATE forums SET
        num_topics   = (SELECT COUNT(*) FROM topics t WHERE t.forum_id = forums.id AND t.status = 'visible'),
        num_posts    = (SELECT COUNT(*) FROM posts p JOIN topics t ON t.id = p.topic_id
                         WHERE t.forum_id = forums.id AND t.status = 'visible' AND p.status = 'visible'),
        last_post_id = (SELECT MAX(t.last_post_id) FROM topics t WHERE t.forum_id = forums.id AND t.status = 'visible');
      UPDATE forums SET last_post_at = (SELECT created_at FROM posts WHERE id = forums.last_post_id);
      UPDATE users SET
        num_posts    = (SELECT COUNT(*) FROM posts p WHERE p.user_id = users.id AND p.status = 'visible'),
        last_post_at = (SELECT MAX(created_at) FROM posts p WHERE p.user_id = users.id AND p.status = 'visible');
    `);
  });
}

function deleteTopic(db: Db, topicId: number): number {
  const ids = db.all<{ id: number }>("SELECT id FROM posts WHERE topic_id = ?", topicId).map((r) => r.id);
  for (const id of ids) db.run("DELETE FROM posts_fts WHERE rowid = ?", id);
  db.run("UPDATE topics SET first_post_id = NULL, last_post_id = NULL, solved_post_id = NULL WHERE id = ?", topicId);
  db.run("DELETE FROM posts WHERE topic_id = ?", topicId);
  db.run("DELETE FROM topics WHERE id = ?", topicId);
  return ids.length;
}

/**
 * Deletes everything moderators marked as spam: posts (a topic's first post
 * takes the whole topic with it) and users together with all their posts.
 * Spam users' emails are banned so they cannot simply register again.
 */
export function applySpamDecisions(db: Db, actor: string): { users: number; posts: number; topics: number } {
  return inTx(db, () => {
    const t = now();
    let posts = 0, topics = 0, users = 0;
    const log = (action: string, target: string, detail: unknown) =>
      db.run("INSERT INTO audit_log (at, user_id, actor, via, action, target, detail) VALUES (?, NULL, ?, 'cli', ?, ?, ?)", t, actor, action, target, JSON.stringify(detail));

    const removePost = (id: number) => {
      const p = db.get<{ id: number; topic_id: number; author_name: string; body: string }>("SELECT id, topic_id, author_name, body FROM posts WHERE id = ?", id);
      if (!p) return;
      const first = db.value<number>("SELECT first_post_id FROM topics WHERE id = ?", p.topic_id);
      const excerpt = plainText(p.body).slice(0, 200);
      if (first === p.id) {
        const subject = db.value<string>("SELECT subject FROM topics WHERE id = ?", p.topic_id);
        posts += deleteTopic(db, p.topic_id);
        topics++;
        log("spam.delete_topic", `topic:${p.topic_id}`, { subject, author: p.author_name, excerpt });
      } else {
        db.run("DELETE FROM posts_fts WHERE rowid = ?", id);
        db.run("UPDATE topics SET solved_post_id = NULL WHERE solved_post_id = ?", id);
        db.run("DELETE FROM posts WHERE id = ?", id);
        posts++;
        log("spam.delete_post", `post:${id}`, { author: p.author_name, excerpt });
      }
    };

    for (const { target_id } of db.all<{ target_id: number }>("SELECT target_id FROM spam_candidates WHERE kind = 'post' AND decision = 'spam'")) {
      removePost(target_id);
    }
    for (const { target_id } of db.all<{ target_id: number }>("SELECT target_id FROM spam_candidates WHERE kind = 'user' AND decision = 'spam'")) {
      const u = db.get<{ id: number; username: string; email: string | null }>("SELECT id, username, email FROM users WHERE id = ?", target_id);
      if (!u) continue;
      // topics they started first (removes other people's replies in those topics too)
      for (const { id } of db.all<{ id: number }>(
        "SELECT p.id FROM posts p JOIN topics t ON t.first_post_id = p.id WHERE p.user_id = ?", u.id,
      )) removePost(id);
      for (const { id } of db.all<{ id: number }>("SELECT id FROM posts WHERE user_id = ?", u.id)) removePost(id);
      if (u.email && !db.get("SELECT 1 FROM bans WHERE kind = 'email' AND value = ?", u.email)) {
        db.run("INSERT INTO bans (kind, value, reason, created_at) VALUES ('email', ?, 'spam', ?)", u.email, t);
      }
      db.run("DELETE FROM users WHERE id = ?", u.id);
      users++;
      log("spam.delete_user", `user:${u.id}`, { username: u.username });
    }
    recountAll(db);
    return { users, posts, topics };
  });
}

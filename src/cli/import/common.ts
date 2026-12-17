/**
 * Pieces shared by the importers (PunBB/FluxBB, phpBB): options, the report,
 * small value helpers, the mojibake repair and the steps around a run.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Db } from "../../db/index.js";
import { EXT, sniffMime } from "../../forum/attachments.js";
import { AVATAR_MAX_BYTES } from "../../forum/profile.js";
import { renderMarkdown } from "../../lib/markdown.js";
import { decodeEntities } from "../../lib/bbcode.js";
import { spamAudit, type Signal } from "../../lib/spam.js";
import type { Source, SourceRow } from "./source.js";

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
  /** phpBB: the board's files/ directory, to import attachments (default: under boardDir) */
  attachmentsDir?: string;
  /** the old board's installation directory: avatars (and phpBB attachments) are read from it */
  boardDir?: string;
  /** where attachments and avatars are written (mcpBB's uploads directory); required with attachmentsDir/boardDir */
  uploadsDir?: string;
  /** MIME types an imported attachment may have (default: every type mcpBB recognizes) */
  uploadTypes?: string[];
  log?: (m: string) => void;
}

export interface Count {
  imported: number;
  skipped: Record<string, number>;
}

export interface ImportReport {
  flavor: "punbb" | "fluxbb" | "phpbb";
  version: string;
  prefix: string;
  source: string;
  durationMs: number;
  categories: Count;
  forums: Count;
  users: Count;
  topics: Count;
  posts: Count;
  attachments: Count;
  groups: Count;
  forumModerators: Count;
  polls: Count;
  messages: Count;
  signatures: Count;
  avatars: Count;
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

export const count = (): Count => ({ imported: 0, skipped: {} });
export const skip = (c: Count, why: string) => {
  c.skipped[why] = (c.skipped[why] ?? 0) + 1;
};

export function newReport(flavor: ImportReport["flavor"], version: string, prefix: string, src: Source): ImportReport {
  return {
    flavor, version, prefix, source: src.describe, durationMs: 0,
    categories: count(), forums: count(), users: count(), topics: count(), posts: count(), attachments: count(),
    groups: count(), forumModerators: count(), polls: count(), messages: count(), signatures: count(), avatars: count(),
    subscriptions: count(), forumSubscriptions: count(), bans: count(), reports: count(),
    settings: [], mojibakeFixed: 0, renamedUsers: [], emailsCleared: [], userSignals: new Map(), audit: null, warnings: [],
  };
}

export const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
export const int = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
};
export const stripHtml = (s: string) => decodeEntities(s.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "")).trim();

export async function collect(src: Source, table: string): Promise<SourceRow[]> {
  const out: SourceRow[] = [];
  for await (const r of src.rows(table)) out.push(r);
  return out;
}

/** The prefix of the one forum in the source: <prefix>posts, topics, users and forums must all exist. */
export function detectPrefix(tables: string[]): string {
  const set = new Set(tables);
  const found = tables
    .filter((t) => t.endsWith("posts"))
    .map((t) => t.slice(0, -"posts".length))
    .filter((p) => set.has(p + "topics") && set.has(p + "users") && set.has(p + "forums"));
  if (found.length === 1) return found[0];
  if (!found.length) throw new Error("no PunBB, FluxBB or phpBB tables found (looked for <prefix>posts, topics, users, forums)");
  throw new Error(`several forums in this source, pick one with --prefix: ${found.map((p) => p || "(no prefix)").join(", ")}`);
}

export function refuseOverExisting(db: Db, opts: ImportOptions): void {
  const existing = db.value<number>("SELECT COUNT(*) FROM posts") ?? 0;
  if (existing > 0 && !opts.replace) throw new Error(`the database already has ${existing} posts; use replace to overwrite forum data`);
}

/** Deletes forum data before a replacing import (inside the import's transaction). */
export function wipeForum(db: Db): void {
  db.exec(`
    DELETE FROM posts_fts; DELETE FROM spam_candidates WHERE decision IS NULL;
    DELETE FROM reports; DELETE FROM topic_reads; DELETE FROM subscriptions; DELETE FROM forum_subscriptions;
    DELETE FROM attachments; DELETE FROM posts; DELETE FROM topics; DELETE FROM forums; DELETE FROM categories;
    DELETE FROM bans; DELETE FROM tokens; DELETE FROM sessions; DELETE FROM user_identities;
    DELETE FROM poll_votes; DELETE FROM poll_options; DELETE FROM polls; DELETE FROM message_recipients; DELETE FROM messages;
    DELETE FROM forum_groups; DELETE FROM forum_moderators; DELETE FROM group_members; DELETE FROM groups;
    DELETE FROM users;
  `);
}

/** Inserts or replaces a board setting and notes it in the report. */
export function settingWriter(db: Db, report: ImportReport) {
  return (k: string, v: string) => {
    db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", k, v);
    report.settings.push(k);
  };
}

/** Warnings about renamed users and cleared emails, the spam audit, the duration. */
export function finishReport(db: Db, report: ImportReport, opts: ImportOptions, log: (m: string) => void, started: number): ImportReport {
  if (report.renamedUsers.length) report.warnings.push(`${report.renamedUsers.length} duplicate usernames were renamed`);
  if (report.emailsCleared.length) report.warnings.push(`${report.emailsCleared.length} accounts shared an email with a more active account; their email was cleared`);
  if (opts.audit !== false) {
    log("spam audit…");
    report.audit = spamAudit(db, report.userSignals, { allowDomains: opts.allowDomains });
  }
  report.durationMs = Date.now() - started;
  return report;
}

/** Picks a unique username and email the way both importers do; returns what to store. */
export function uniqueIdentity(report: ImportReport, names: Set<string>, emails: Set<string>, id: number, username: string, email: string | null) {
  if (names.has(username.toLowerCase())) {
    const to = `${username}-${id}`;
    report.renamedUsers.push({ id, from: username, to });
    username = to;
  }
  names.add(username.toLowerCase());
  if (email && emails.has(email.toLowerCase())) {
    report.emailsCleared.push({ id, email });
    email = null;
  }
  if (email) emails.add(email.toLowerCase());
  return { username, email };
}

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

/** fixMojibake that counts its repairs in the report. */
export function fixer(report: ImportReport) {
  return (s: string) => {
    const f = fixMojibake(s);
    if (f !== s) report.mojibakeFixed++;
    return f;
  };
}

/** Copies an avatar picture of an imported user into uploads/avatars/; returns false when the file is unusable. */
export function importAvatar(db: Db, report: ImportReport, uploadsDir: string, userId: number, file: string): boolean {
  if (!existsSync(file) || !statSync(file).isFile()) {
    skip(report.avatars, "file missing");
    return false;
  }
  const bytes = readFileSync(file);
  const mime = sniffMime(bytes);
  if (!mime || !mime.startsWith("image/")) {
    skip(report.avatars, "not a PNG, JPEG, GIF or WebP picture");
    return false;
  }
  if (bytes.length > AVATAR_MAX_BYTES * 4) {
    skip(report.avatars, "picture too large");
    return false;
  }
  const dir = join(uploadsDir, "avatars");
  mkdirSync(dir, { recursive: true });
  const name = `${userId}-${randomBytes(4).toString("hex")}.${EXT[mime]}`;
  writeFileSync(join(dir, name), bytes);
  db.run("UPDATE users SET avatar = ? WHERE id = ?", name, userId);
  report.avatars.imported++;
  return true;
}

/** Stores an imported signature (Markdown) when it has any text. */
export function importSignature(db: Db, report: ImportReport, userId: number, markdown: string): void {
  const sig = markdown.replace(/\n{3,}/g, "\n\n").trim();
  if (!sig) return;
  db.run("UPDATE users SET signature = ?, signature_html = ? WHERE id = ?", sig, renderMarkdown(sig), userId);
  report.signatures.imported++;
}

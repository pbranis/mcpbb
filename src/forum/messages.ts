/**
 * Private messages between members. A message has a sender and one or more
 * recipients; replies stay in the conversation of the first message
 * (thread_id). Each side deletes only its own copy.
 *
 * Spam guard: members who are not trusted yet (no approved post) may write
 * only to staff or answer a conversation they were sent.
 */
import { now } from "../db/index.js";
import { renderMarkdown, excerpt } from "../lib/markdown.js";
import { t } from "../lib/i18n.js";
import { audit } from "./audit.js";
import { getUserByName } from "./users.js";
import { ForumError, isMod, type Ctx, type User, type Via } from "./types.js";

export const MESSAGE_LIMITS = { recipients: 10, subjectMax: 120, bodyMax: 20_000 };

export interface Message {
  id: number;
  thread_id: number;
  sender_id: number | null;
  sender_name: string;
  subject: string;
  body: string;
  html: string;
  created_at: number;
  sender_deleted: number;
}

export type MessageRow = Message & { read_at: number | null; recipients: string; unread_count?: number };

export function messagesEnabled(ctx: Ctx): boolean {
  return ctx.settings.bool("messages.enabled");
}

function requireMember(ctx: Ctx, actor: User | null): asserts actor is User {
  if (!actor) throw new ForumError("unauthorized", "login_required");
  if (actor.status !== "active") throw new ForumError("forbidden", "account_inactive");
  if (!messagesEnabled(ctx)) throw new ForumError("forbidden", "messages_off");
}

export function unreadMessages(ctx: Ctx, user: User | null): number {
  if (!user || !messagesEnabled(ctx)) return 0;
  return ctx.db.value<number>("SELECT COUNT(*) FROM message_recipients WHERE user_id = ? AND deleted = 0 AND read_at IS NULL", user.id) ?? 0;
}

const RECIPIENTS = `(SELECT GROUP_CONCAT(u.username, ', ') FROM message_recipients r2 JOIN users u ON u.id = r2.user_id WHERE r2.message_id = m.id)`;

/** Received messages, newest first. */
export function inbox(ctx: Ctx, user: User, limit = 30, offset = 0) {
  const total = ctx.db.value<number>("SELECT COUNT(*) FROM message_recipients WHERE user_id = ? AND deleted = 0", user.id) ?? 0;
  const rows = ctx.db.all<MessageRow>(
    `SELECT m.*, r.read_at, ${RECIPIENTS} AS recipients FROM message_recipients r JOIN messages m ON m.id = r.message_id
      WHERE r.user_id = ? AND r.deleted = 0 ORDER BY m.id DESC LIMIT ? OFFSET ?`,
    user.id, limit, offset,
  );
  return { total, rows };
}

/** Sent messages, newest first. */
export function outbox(ctx: Ctx, user: User, limit = 30, offset = 0) {
  const total = ctx.db.value<number>("SELECT COUNT(*) FROM messages WHERE sender_id = ? AND sender_deleted = 0", user.id) ?? 0;
  const rows = ctx.db.all<MessageRow>(
    `SELECT m.*, NULL AS read_at, ${RECIPIENTS} AS recipients FROM messages m
      WHERE m.sender_id = ? AND m.sender_deleted = 0 ORDER BY m.id DESC LIMIT ? OFFSET ?`,
    user.id, limit, offset,
  );
  return { total, rows };
}

/** True when the user sent the message or received it (and has not deleted their copy). */
function party(ctx: Ctx, user: User, m: Message): boolean {
  if (m.sender_id === user.id && !m.sender_deleted) return true;
  return !!ctx.db.get("SELECT 1 FROM message_recipients WHERE message_id = ? AND user_id = ? AND deleted = 0", m.id, user.id);
}

/** A conversation as the user sees it: its messages they sent or received, oldest first; marks them read. */
export function conversation(ctx: Ctx, actor: User | null, messageId: number): { subject: string; thread_id: number; messages: MessageRow[]; participants: { id: number | null; username: string }[] } {
  requireMember(ctx, actor);
  const first = ctx.db.get<Message>("SELECT * FROM messages WHERE id = ?", messageId);
  if (!first || !party(ctx, actor, first)) throw new ForumError("not_found", "not_found");
  const all = ctx.db.all<MessageRow>(
    `SELECT m.*, (SELECT read_at FROM message_recipients WHERE message_id = m.id AND user_id = ?) AS read_at, ${RECIPIENTS} AS recipients
       FROM messages m WHERE m.thread_id = ? ORDER BY m.id`,
    actor.id, first.thread_id,
  );
  const messages = all.filter((m) => party(ctx, actor, m));
  ctx.db.run(
    `UPDATE message_recipients SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND message_id IN (SELECT id FROM messages WHERE thread_id = ?)`,
    now(), actor.id, first.thread_id,
  );
  const people = new Map<string, number | null>();
  for (const m of messages) {
    people.set(m.sender_name, m.sender_id);
    for (const r of ctx.db.all<{ id: number; username: string }>("SELECT u.id, u.username FROM message_recipients r JOIN users u ON u.id = r.user_id WHERE r.message_id = ?", m.id)) {
      people.set(r.username, r.id);
    }
  }
  const root = all[0] ?? first;
  return { subject: root.subject, thread_id: first.thread_id, messages, participants: [...people].map(([username, id]) => ({ id, username })) };
}

/** May the sender start a conversation with these people? */
function checkTrust(ctx: Ctx, actor: User, to: User[]): void {
  if (isMod(actor) || actor.trusted) return;
  if (to.every((u) => u.role === "admin" || u.role === "moderator")) return;
  throw new ForumError("forbidden", "messages_untrusted");
}

export interface NewMessage {
  /** usernames, for a new conversation */
  to?: string[];
  /** a message of the conversation being answered; the reply goes to everybody in it */
  replyTo?: number;
  subject?: string;
  body: string;
}

export function sendMessage(ctx: Ctx, actor: User | null, via: Via, input: NewMessage): Message {
  requireMember(ctx, actor);
  const body = input.body.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
  if (!body.trim()) throw new ForumError("invalid", "body_empty");
  if (body.length > MESSAGE_LIMITS.bodyMax) throw new ForumError("invalid", "body_long");
  let threadId: number | null = null;
  let subject = (input.subject ?? "").replace(/\s+/g, " ").trim().slice(0, MESSAGE_LIMITS.subjectMax);
  let to: User[];
  if (input.replyTo) {
    const parent = ctx.db.get<Message>("SELECT * FROM messages WHERE id = ?", input.replyTo);
    if (!parent || !party(ctx, actor, parent)) throw new ForumError("not_found", "not_found");
    threadId = parent.thread_id;
    const root = ctx.db.get<Message>("SELECT * FROM messages WHERE id = ?", parent.thread_id) ?? parent;
    subject ||= root.subject.startsWith("Re: ") ? root.subject : `Re: ${root.subject}`;
    const ids = new Set<number>();
    for (const m of ctx.db.all<{ id: number; sender_id: number | null }>("SELECT id, sender_id FROM messages WHERE thread_id = ?", threadId)) {
      if (m.sender_id) ids.add(m.sender_id);
      for (const r of ctx.db.all<{ user_id: number }>("SELECT user_id FROM message_recipients WHERE message_id = ?", m.id)) ids.add(r.user_id);
    }
    ids.delete(actor.id);
    to = [...ids].map((id) => ctx.db.get<User>("SELECT * FROM users WHERE id = ?", id)!).filter((u) => u && u.status === "active");
    if (to.length === 0) throw new ForumError("invalid", "messages_no_recipient");
  } else {
    const names = [...new Set((input.to ?? []).map((n) => n.trim()).filter(Boolean))];
    if (names.length === 0) throw new ForumError("invalid", "messages_no_recipient");
    if (names.length > MESSAGE_LIMITS.recipients) throw new ForumError("invalid", "messages_too_many");
    to = names.map((n) => {
      const u = getUserByName(ctx, n);
      if (!u || u.status !== "active") throw new ForumError("not_found", "user_not_found");
      if (u.id === actor.id) throw new ForumError("invalid", "messages_self");
      return u;
    });
    if (!subject) throw new ForumError("invalid", "subject_short");
    checkTrust(ctx, actor, to);
  }
  const id = ctx.db.tx(() => {
    const t0 = now();
    const mid = ctx.db.run(
      "INSERT INTO messages (thread_id, sender_id, sender_name, subject, body, html, created_at) VALUES (0, ?, ?, ?, ?, ?, ?)",
      actor.id, actor.username, subject, body, renderMarkdown(body), t0,
    ).lastInsertRowid;
    ctx.db.run("UPDATE messages SET thread_id = ? WHERE id = ?", threadId ?? mid, mid);
    for (const u of to) ctx.db.run("INSERT INTO message_recipients (message_id, user_id) VALUES (?, ?)", mid, u.id);
    if (via === "mcp") audit(ctx, actor, via, "message.send", `message:${mid}`, { to: to.map((u) => u.username) });
    return mid;
  });
  const msg = ctx.db.get<Message>("SELECT * FROM messages WHERE id = ?", id)!;
  notifyMessage(ctx, msg, to);
  return msg;
}

/** Removes the user's copy; the message disappears once nobody keeps it. */
export function deleteMessage(ctx: Ctx, actor: User | null, messageId: number): void {
  requireMember(ctx, actor);
  const m = ctx.db.get<Message>("SELECT * FROM messages WHERE id = ?", messageId);
  if (!m || !party(ctx, actor, m)) throw new ForumError("not_found", "not_found");
  ctx.db.tx(() => {
    if (m.sender_id === actor.id) ctx.db.run("UPDATE messages SET sender_deleted = 1 WHERE id = ?", m.id);
    ctx.db.run("UPDATE message_recipients SET deleted = 1, read_at = COALESCE(read_at, ?) WHERE message_id = ? AND user_id = ?", now(), m.id, actor.id);
    const kept = ctx.db.value<number>(
      "SELECT (SELECT sender_deleted = 0 FROM messages WHERE id = ?) + (SELECT COUNT(*) FROM message_recipients WHERE message_id = ? AND deleted = 0)", m.id, m.id,
    );
    if (!kept) ctx.db.run("DELETE FROM messages WHERE id = ?", m.id);
  });
}

function localeOf(ctx: Ctx, u: User): string {
  return u.locale || ctx.settings.get("board.locale");
}

function notifyMessage(ctx: Ctx, m: Message, to: User[]): void {
  for (const u of to) {
    if (!u.email || !u.email_verified || !u.notify_replies) continue;
    const loc = localeOf(ctx, u);
    ctx.mail.enqueue({
      to: u.email,
      subject: t(loc, "mail.message_subject", { name: m.sender_name, subject: m.subject }),
      text: t(loc, "mail.message_body", { name: m.sender_name, subject: m.subject, excerpt: excerpt(m.body, 600), url: `${ctx.config.publicUrl}/messages/${m.id}` }),
    });
  }
}

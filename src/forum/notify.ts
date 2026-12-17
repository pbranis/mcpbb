/**
 * Email notifications: subscribers on new posts, moderators on posts waiting
 * for approval and on reports. Unsubscribe links are signed, so they work
 * without logging in.
 */
import { Labels } from "./l10n.js";
import { createHmac } from "node:crypto";
import { excerpt } from "../lib/markdown.js";
import { t } from "../lib/i18n.js";
import { safeEqual } from "../lib/util.js";
import { postPath } from "./urls.js";
import { canReadForum } from "./access.js";
import type { Ctx, Post, Topic, User } from "./types.js";

export function unsubscribeSig(ctx: Ctx, kind: "t" | "f", userId: number, id: number): string {
  return createHmac("sha256", ctx.config.secret).update(`unsub:${kind}:${userId}:${id}`).digest("base64url").slice(0, 32);
}

export function checkUnsubscribeSig(ctx: Ctx, kind: "t" | "f", userId: number, id: number, sig: string): boolean {
  return safeEqual(unsubscribeSig(ctx, kind, userId, id), sig);
}

function unsubscribeUrl(ctx: Ctx, kind: "t" | "f", userId: number, id: number): string {
  return `${ctx.config.publicUrl}/unsubscribe?k=${kind}&u=${userId}&i=${id}&s=${unsubscribeSig(ctx, kind, userId, id)}`;
}

const localeOf = (ctx: Ctx, u: { locale: string | null }) => u.locale || ctx.settings.get("board.locale");

export function notifyNewPost(ctx: Ctx, topic: Topic, post: Post, isNewTopic: boolean): void {
  const url = `${ctx.config.publicUrl}${postPath(post.id)}`;
  const text = excerpt(post.body, 600);
  const sent = new Set<number>();
  const recipients = ctx.db.all<User>(
    `SELECT u.* FROM subscriptions s JOIN users u ON u.id = s.user_id
      WHERE s.topic_id = ? AND u.id <> ? AND u.status = 'active' AND u.email_verified = 1 AND u.email IS NOT NULL`,
    topic.id, post.user_id ?? 0,
  ).filter((u) => canReadForum(ctx, u, topic.forum_id));
  for (const u of recipients) {
    const loc = localeOf(ctx, u);
    const unsub = unsubscribeUrl(ctx, "t", u.id, topic.id);
    ctx.mail.enqueue({
      to: u.email!,
      subject: t(loc, "mail.reply_subject", { subject: topic.subject }),
      text: `${t(loc, "mail.reply_body", { author: post.author_name, subject: topic.subject, excerpt: text, url })}\n\n-- \n${t(loc, "mail.unsubscribe", { url: unsub })}`,
      headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    });
    sent.add(u.id);
  }
  if (isNewTopic) {
    const forum = ctx.db.get<{ id: number; name: string }>("SELECT id, name FROM forums WHERE id = ?", topic.forum_id)!;
    const fans = ctx.db.all<User>(
      `SELECT u.* FROM forum_subscriptions s JOIN users u ON u.id = s.user_id
        WHERE s.forum_id = ? AND u.id <> ? AND u.status = 'active' AND u.email_verified = 1 AND u.email IS NOT NULL`,
      forum.id, post.user_id ?? 0,
    ).filter((u) => canReadForum(ctx, u, topic.forum_id));
    for (const u of fans) {
      if (sent.has(u.id)) continue;
      const loc = localeOf(ctx, u);
      const unsub = unsubscribeUrl(ctx, "f", u.id, forum.id);
      ctx.mail.enqueue({
        to: u.email!,
        subject: t(loc, "mail.topic_subject", { forum: new Labels(ctx, loc).forumName(forum), subject: topic.subject }),
        text: `${t(loc, "mail.topic_body", { author: post.author_name, subject: topic.subject, forum: new Labels(ctx, loc).forumName(forum), excerpt: text, url })}\n\n-- \n${t(loc, "mail.unsubscribe", { url: unsub })}`,
        headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
      });
    }
  }
}

/** Who hears about a post waiting or reported: the fixed list or the board's moderators, plus the forum's own moderators. */
function moderatorAddresses(ctx: Ctx, forumId: number): { email: string; locale: string }[] {
  const fixed = ctx.settings.get("moderation.notify").split(/[\s,;]+/).filter((e) => e.includes("@"));
  const dflt = ctx.settings.get("board.locale");
  const forumMods = ctx.db
    .all<User>("SELECT u.* FROM forum_moderators m JOIN users u ON u.id = m.user_id WHERE m.forum_id = ? AND u.status = 'active' AND u.email IS NOT NULL", forumId)
    .map((u) => ({ email: u.email!, locale: localeOf(ctx, u) }));
  const board = fixed.length
    ? fixed.map((email) => ({ email, locale: dflt }))
    : ctx.db
      .all<User>("SELECT * FROM users WHERE role IN ('admin', 'moderator') AND status = 'active' AND email IS NOT NULL")
      .map((u) => ({ email: u.email!, locale: localeOf(ctx, u) }));
  const seen = new Set<string>();
  return [...board, ...forumMods].filter((m) => !seen.has(m.email.toLowerCase()) && seen.add(m.email.toLowerCase()));
}

export function notifyModerators(
  ctx: Ctx,
  kind: "pending" | "report",
  d: { topic: Topic; post: Post; reason?: string; reporter?: string },
): void {
  const base = ctx.config.publicUrl;
  for (const m of moderatorAddresses(ctx, d.topic.forum_id)) {
    if (kind === "pending") {
      ctx.mail.enqueue({
        to: m.email,
        subject: t(m.locale, "mail.pending_subject", { subject: d.topic.subject }),
        text: t(m.locale, "mail.pending_body", { author: d.post.author_name, subject: d.topic.subject, excerpt: excerpt(d.post.body, 600), url: `${base}/moderation` }),
      });
    } else {
      ctx.mail.enqueue({
        to: m.email,
        subject: t(m.locale, "mail.report_subject", { subject: d.topic.subject }),
        text: t(m.locale, "mail.report_body", {
          reporter: d.reporter ?? "", author: d.post.author_name, subject: d.topic.subject, reason: d.reason ?? "",
          url: `${base}${postPath(d.post.id)}`, queue: `${base}/moderation`,
        }),
      });
    }
  }
}

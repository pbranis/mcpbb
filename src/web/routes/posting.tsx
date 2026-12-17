import { Hono } from "hono";
import {
  createReply, createTopic, deletePost, editPost, forumById, getForum, getPost, getTopic, markSolved, reportPost, subscribe, subscribeForum,
  unsubscribe, updateTopic, canStartTopic,
} from "../../forum/content.js";
import { getPoll, pollFromForm, vote, type PollInput } from "../../forum/polls.js";
import { attachmentsFor, removeAttachment, saveUpload } from "../../forum/attachments.js";
import { ForumError, type Ctx, type User } from "../../forum/types.js";
import { forumPath, postPath, topicPath } from "../../forum/urls.js";
import { renderMarkdown } from "../../lib/markdown.js";
import { limiter } from "../../lib/ratelimit.js";
import { quoteMarkdown } from "../../lib/text.js";
import type { AppEnv, C } from "../env.js";
import { Crumbs, Editor, PageHead, PollFields } from "../components.js";
import { excerpt } from "../../lib/markdown.js";
import { Hidden } from "../layout.js";
import { checkFormStamp } from "../security.js";

type Body = Record<string, string | File | (string | File)[]>;

function requireUser(c: C): User {
  const u = c.var.user;
  if (!u) throw new ForumError("unauthorized", "login_required");
  return u;
}

const str = (v: unknown) => (typeof v === "string" ? v : Array.isArray(v) ? String(v.find((x) => typeof x === "string") ?? "") : "");
const files = (v: unknown): File[] => (Array.isArray(v) ? v : v ? [v] : []).filter((f): f is File => typeof f === "object" && f !== null && "arrayBuffer" in f && (f as File).size > 0);
const POLL_FIELDS = ["poll_question", "poll_options", "poll_max", "poll_days", "poll_change"];
const pollValues = (body: Body) => Object.fromEntries(POLL_FIELDS.map((k) => [k, str(body[k])]));

const ids = (v: unknown): number[] => (Array.isArray(v) ? v : v ? [v] : []).map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0);

async function saveFiles(ctx: Ctx, user: User, list: File[]): Promise<number[]> {
  const out: number[] = [];
  for (const f of list.slice(0, 10)) {
    const a = saveUpload(ctx, user, { name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
    out.push(a.id);
  }
  return out;
}

/** Bot check for members who are not trusted yet. Returns an error key or null. */
function botCheck(ctx: Ctx, user: User, body: Body): string | null {
  if (user.trusted) return null;
  const r = checkFormStamp(ctx, body as Record<string, unknown>, 3);
  return r === "ok" ? null : r === "fast" ? "too_fast" : "spam_check";
}

export function postingRoutes(ctx: Ctx) {
  const app = new Hono<AppEnv>();
  const errText = (c: C, e: unknown) => {
    if (e instanceof ForumError) return c.var.t(`err.${e.message}`);
    throw e;
  };

  // ------------------------------------------------------------------ new topic
  const newTopicPage = (c: C, forumId: number, v: { subject?: string; body?: string; error?: string | null; poll?: Record<string, string> } = {}, status = 200) => {
    const t = c.var.t;
    const forum = getForum(ctx, c.var.user, forumId);
    return c.var.render(t("forum.new_topic"), (
      <>
        <Crumbs items={[{ href: "/", label: t("nav.index") }, { href: forumPath(forum), label: c.var.lx.forumName(forum) }, { label: t("forum.new_topic") }]} />
        <div class="compose">
        <PageHead title={t("forum.new_topic")} eyebrow={c.var.lx.forumName(forum)} sub={t("editor.new_topic_sub")} />
        <Editor ctx={ctx} c={c} action={`/forum/${forum.id}/new`} submit={t("editor.submit_topic")} showSubject subject={v.subject} body={v.body} error={v.error} cancel={forumPath(forum)}
          extra={<PollFields c={c} values={v.poll} />} />
        </div>
      </>
    ), { status, noindex: true });
  };

  app.get("/forum/:id/new", (c) => {
    const user = c.var.user;
    if (!user) return c.redirect(`/login?next=${encodeURIComponent(c.req.path)}`);
    const forum = getForum(ctx, user, Number(c.req.param("id")));
    if (!canStartTopic(ctx, forum, user)) throw new ForumError("forbidden", "forum_locked");
    return newTopicPage(c, forum.id);
  });

  app.post("/forum/:id/new", async (c) => {
    const user = requireUser(c);
    const forumId = Number(c.req.param("id"));
    const body = (await c.req.parseBody({ all: true })) as Body;
    const subject = str(body.subject), text = str(body.body);
    const poll = pollValues(body);
    const bot = botCheck(ctx, user, body);
    if (bot) return newTopicPage(c, forumId, { subject, body: text, poll, error: c.var.t(`err.${bot}`) }, 400);
    if (!limiter.hit(`post:${user.id}`, 20, 3600)) return newTopicPage(c, forumId, { subject, body: text, poll, error: c.var.t("err.rate_limited") }, 429);
    try {
      const pollInput = pollFromForm((k) => poll[k] ?? "");
      const att = await saveFiles(ctx, user, files(body.files));
      const { topic, post } = createTopic(ctx, user, "web", { forumId, subject, body: text, attachmentIds: att, ip: c.var.ip, poll: pollInput });
      return c.redirect(post.status === "pending" ? `${topicPath(topic)}?notice=topic.pending_note` : topicPath(topic));
    } catch (e) {
      return newTopicPage(c, forumId, { subject, body: text, poll, error: errText(c, e) }, e instanceof ForumError ? e.status : 500);
    }
  });

  // ------------------------------------------------------------------ reply
  const replyPage = (c: C, topicId: number, v: { body?: string; error?: string | null } = {}, status = 200) => {
    const t = c.var.t;
    const topic = getTopic(ctx, c.var.user, topicId);
    const forum = getForum(ctx, c.var.user, topic.forum_id);
    return c.var.render(`${t("topic.reply")}: ${topic.subject}`, (
      <>
        <Crumbs items={[{ href: "/", label: t("nav.index") }, { href: forumPath(forum), label: c.var.lx.forumName(forum) }, { href: topicPath(topic), label: topic.subject }, { label: t("topic.reply") }]} />
        <div class="compose">
          <PageHead title={t("topic.reply")} eyebrow={topic.subject} />
          <Editor ctx={ctx} c={c} action={`/topic/${topic.id}/reply`} submit={t("editor.submit")} body={v.body} error={v.error} cancel={topicPath(topic)} />
        </div>
      </>
    ), { status, noindex: true });
  };

  app.get("/topic/:id/reply", (c) => {
    if (!c.var.user) return c.redirect(`/login?next=${encodeURIComponent(c.req.path + new URL(c.req.url).search)}`);
    const quote = Number(c.req.query("quote") ?? 0);
    let body = "";
    if (quote) {
      try {
        const p = getPost(ctx, c.var.user, quote);
        body = quoteMarkdown(p.author_name, p.body);
      } catch { /* ignore missing quote */ }
    }
    return replyPage(c, Number(c.req.param("id")), { body });
  });

  app.post("/topic/:id/reply", async (c) => {
    const user = requireUser(c);
    const topicId = Number(c.req.param("id"));
    const body = (await c.req.parseBody({ all: true })) as Body;
    const text = str(body.body);
    const bot = botCheck(ctx, user, body);
    if (bot) return replyPage(c, topicId, { body: text, error: c.var.t(`err.${bot}`) }, 400);
    if (!limiter.hit(`post:${user.id}`, 30, 3600)) return replyPage(c, topicId, { body: text, error: c.var.t("err.rate_limited") }, 429);
    try {
      const att = await saveFiles(ctx, user, files(body.files));
      const post = createReply(ctx, user, "web", { topicId, body: text, attachmentIds: att, ip: c.var.ip });
      return c.redirect(post.status === "pending" ? `${postPath(post.id)}?notice=topic.pending_note` : postPath(post.id));
    } catch (e) {
      return replyPage(c, topicId, { body: text, error: errText(c, e) }, e instanceof ForumError ? e.status : 500);
    }
  });

  // ------------------------------------------------------------------ edit
  const editPage = (c: C, postId: number, v: { body?: string; subject?: string; error?: string | null; poll?: Record<string, string> } = {}, status = 200) => {
    const t = c.var.t;
    const post = getPost(ctx, c.var.user, postId);
    const topic = getTopic(ctx, c.var.user, post.topic_id);
    const isFirst = topic.first_post_id === post.id;
    const poll = isFirst ? getPoll(ctx, topic.id, c.var.user) : null;
    return c.var.render(t("editor.edit_post"), (
      <>
        <Crumbs items={[{ href: "/", label: t("nav.index") }, { href: topicPath(topic), label: topic.subject }, { label: t("editor.edit_post") }]} />
        <div class="compose">
        <PageHead title={t("editor.edit_post")} eyebrow={topic.subject} />
        <Editor ctx={ctx} c={c} action={`/post/${post.id}/edit`} submit={t("editor.save")} showSubject={isFirst}
          subject={v.subject ?? topic.subject} body={v.body ?? post.body} error={v.error} cancel={postPath(post.id)}
          attachments={attachmentsFor(ctx, [post.id]).get(post.id) ?? []}
          extra={isFirst ? <PollFields c={c} poll={poll} values={v.poll} /> : undefined} />
        </div>
      </>
    ), { status, noindex: true });
  };

  app.get("/post/:id/edit", (c) => {
    if (!c.var.user) return c.redirect(`/login?next=${encodeURIComponent(c.req.path)}`);
    return editPage(c, Number(c.req.param("id")));
  });

  app.post("/post/:id/edit", async (c) => {
    const user = requireUser(c);
    const postId = Number(c.req.param("id"));
    const body = (await c.req.parseBody({ all: true })) as Body;
    const text = str(body.body);
    const subject = body.subject !== undefined ? str(body.subject) : undefined;
    const pollForm = pollValues(body);
    try {
      // the poll fields come only with the first post's form
      let poll: PollInput | null | undefined;
      if ("poll_question" in body) {
        const post = getPost(ctx, user, postId);
        poll = str(body.poll_remove) === "1" ? null : pollFromForm((k) => pollForm[k] ?? "", getPoll(ctx, post.topic_id, user));
      }
      for (const id of ids(body.remove_attachment)) {
        const a = ctx.db.get<{ post_id: number }>("SELECT post_id FROM attachments WHERE id = ?", id);
        if (a?.post_id === postId) removeAttachment(ctx, user, id);
      }
      const att = await saveFiles(ctx, user, files(body.files));
      editPost(ctx, user, "web", postId, { body: text, subject, attachmentIds: att, poll });
      return c.redirect(postPath(postId));
    } catch (e) {
      return editPage(c, postId, { body: text, subject, poll: pollForm, error: errText(c, e) }, e instanceof ForumError ? e.status : 500);
    }
  });

  // ------------------------------------------------------------------ small actions
  app.post("/post/:id/delete", (c) => {
    const user = requireUser(c);
    const post = getPost(ctx, user, Number(c.req.param("id")));
    const topic = getTopic(ctx, user, post.topic_id);
    const { topicDeleted } = deletePost(ctx, user, "web", post.id);
    return c.redirect(topicDeleted ? forumPath(forumById(ctx, topic.forum_id)) : topicPath(topic));
  });

  app.post("/topic/:id/solved", async (c) => {
    const user = requireUser(c);
    const body = await c.req.parseBody();
    const postId = str(body.post) ? Number(str(body.post)) : null;
    const topic = markSolved(ctx, user, "web", Number(c.req.param("id")), postId);
    return c.redirect(postId ? postPath(postId) : topicPath(topic));
  });

  app.post("/topic/:id/subscribe", async (c) => {
    const user = requireUser(c);
    const topic = getTopic(ctx, user, Number(c.req.param("id")));
    const body = await c.req.parseBody();
    if (str(body.on) === "1") subscribe(ctx, user.id, topic.id);
    else unsubscribe(ctx, user.id, topic.id);
    return c.redirect(topicPath(topic) + "#reply");
  });

  app.post("/forum/:id/subscribe", async (c) => {
    const user = requireUser(c);
    const forum = getForum(ctx, user, Number(c.req.param("id")));
    const body = await c.req.parseBody();
    subscribeForum(ctx, user.id, forum.id, str(body.on) === "1");
    return c.redirect(forumPath(forum));
  });

  app.post("/topic/:id/moderate", async (c) => {
    const user = requireUser(c);
    const body = await c.req.parseBody();
    const u: { closed?: boolean; sticky?: 0 | 1 | 2; forumId?: number } = {};
    if (str(body.closed)) u.closed = str(body.closed) === "1";
    if (str(body.sticky)) u.sticky = str(body.sticky) === "2" ? 2 : str(body.sticky) === "1" ? 1 : 0;
    if (str(body.move)) u.forumId = Number(str(body.forum_id));
    const topic = updateTopic(ctx, user, "web", Number(c.req.param("id")), u);
    return c.redirect(topicPath(topic));
  });

  app.post("/topic/:id/vote", async (c) => {
    const user = requireUser(c);
    const topic = getTopic(ctx, user, Number(c.req.param("id")));
    const body = await c.req.parseBody({ all: true });
    try {
      vote(ctx, user, topic, ids(body.option));
    } catch (e) {
      if (e instanceof ForumError) return c.redirect(`${topicPath(topic)}?error=${e.message}#poll`);
      throw e;
    }
    return c.redirect(`${topicPath(topic)}#poll`);
  });

  // ------------------------------------------------------------------ report
  app.get("/post/:id/report", (c) => {
    const t = c.var.t;
    if (!c.var.user) return c.redirect(`/login?next=${encodeURIComponent(c.req.path)}`);
    const post = getPost(ctx, c.var.user, Number(c.req.param("id")));
    return c.var.render(t("topic.report"), (
      <>
        <div class="compose narrow-compose">
          <PageHead title={t("topic.report")} sub={t("topic.report_sub")} />
          <blockquote class="quote-card"><strong>{post.author_name}</strong><span>{excerpt(post.body, 400)}</span></blockquote>
          <form method="post" class="card">
            <Hidden c={c} />
            <label class="field"><span class="label">{t("topic.report_reason")}</span><textarea name="reason" rows={4} required maxlength={1000}></textarea></label>
            <div class="actions actions-end"><a class="btn btn-ghost" href={postPath(post.id)}>{t("editor.cancel")}</a><button class="btn btn-primary">{t("topic.report")}</button></div>
          </form>
        </div>
      </>
    ), { noindex: true });
  });

  app.post("/post/:id/report", async (c) => {
    const user = requireUser(c);
    if (!limiter.hit(`report:${user.id}`, 10, 3600)) throw new ForumError("rate_limited", "rate_limited");
    const body = await c.req.parseBody();
    const id = Number(c.req.param("id"));
    reportPost(ctx, user, id, str(body.reason));
    return c.redirect(`${postPath(id)}?notice=topic.report_sent`);
  });

  // ------------------------------------------------------------------ live preview (JS)
  app.post("/preview", async (c) => {
    requireUser(c);
    const body = await c.req.parseBody();
    return c.html(renderMarkdown(str(body.body).slice(0, 60000)));
  });

  return app;
}

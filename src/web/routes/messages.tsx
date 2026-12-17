/** Private messages: inbox, sent messages, conversations, writing. */
import { Hono } from "hono";
import { conversation, deleteMessage, inbox, MESSAGE_LIMITS, messagesEnabled, outbox, sendMessage } from "../../forum/messages.js";
import { getUser } from "../../forum/users.js";
import { ForumError, type Ctx, type User } from "../../forum/types.js";
import { limiter } from "../../lib/ratelimit.js";
import { quoteMarkdown } from "../../lib/text.js";
import { clampInt } from "../../lib/util.js";
import type { AppEnv, C } from "../env.js";
import { Empty, Html, PageHead } from "../components.js";
import { Avatar, Icon } from "../icons.js";
import { ErrorBox, Hidden, Pager, Time, UserLink } from "../layout.js";

const str = (v: unknown) => (typeof v === "string" ? v : "");

export function messageRoutes(ctx: Ctx) {
  const app = new Hono<AppEnv>();
  const guard = async (c: C, next: () => Promise<void>) => {
    if (!c.var.user) return c.redirect(`/login?next=${encodeURIComponent(c.req.path + new URL(c.req.url).search)}`);
    if (!messagesEnabled(ctx)) throw new ForumError("not_found", "not_found");
    await next();
  };
  app.use("/messages", guard);
  app.use("/messages/*", guard);
  const errText = (c: C, e: unknown) => {
    if (e instanceof ForumError) return c.var.t(`err.${e.message}`);
    throw e;
  };

  app.get("/messages", (c) => {
    const t = c.var.t;
    const user = c.var.user as User;
    const sent = c.req.query("box") === "sent";
    const page = clampInt(c.req.query("page"), 1, 10000, 1);
    const per = 30;
    const { total, rows } = sent ? outbox(ctx, user, per, (page - 1) * per) : inbox(ctx, user, per, (page - 1) * per);
    return c.var.render(t("messages.title"), (
      <>
        <PageHead title={t("messages.title")} actions={<a class="btn btn-primary" href="/messages/new"><Icon name="plus" />{t("messages.new")}</a>} />
        <nav class="seg seg-nav msg-tabs">
          <a href="/messages" class={`seg-btn${sent ? "" : " on"}`}>{t("messages.inbox")}</a>
          <a href="/messages?box=sent" class={`seg-btn${sent ? " on" : ""}`}>{t("messages.sent")}</a>
        </nav>
        {rows.length === 0 && <Empty icon="inbox">{t("messages.empty")}</Empty>}
        <ul class="msg-list">
          {rows.map((m) => (
            <li class={`msg-item${!sent && !m.read_at ? " unread" : ""}`}>
              <Avatar name={sent ? m.recipients ?? "?" : m.sender_name} size={28} />
              <div>
                <a href={`/messages/${m.id}#m${m.id}`} class="msg-subject">{m.subject}</a>
                <div class="msg-who">{sent ? t("messages.to", { names: m.recipients ?? "" }) : m.sender_name}</div>
              </div>
              <span class="msg-who"><Time c={c} ts={m.created_at} /></span>
            </li>
          ))}
        </ul>
        <Pager c={c} page={page} pages={Math.max(1, Math.ceil(total / per))} href={(p) => `/messages?${sent ? "box=sent&" : ""}page=${p}`} />
      </>
    ), { noindex: true });
  });

  const composePage = (c: C, v: { to?: string; subject?: string; body?: string; error?: string | null }, status = 200) => {
    const t = c.var.t;
    return c.var.render(t("messages.new"), (
      <div class="compose narrow-compose">
        <PageHead title={t("messages.new")} />
        <ErrorBox message={v.error} />
        <form method="post" action="/messages/new" class="card">
          <Hidden c={c} />
          <label class="field"><span class="label">{t("messages.recipients")}</span>
            <input class="input" name="to" value={v.to ?? ""} required placeholder={t("messages.recipients_hint", { n: MESSAGE_LIMITS.recipients })} autocomplete="off" />
          </label>
          <label class="field"><span class="label">{t("editor.subject")}</span>
            <input class="input" name="subject" value={v.subject ?? ""} required maxlength={MESSAGE_LIMITS.subjectMax} />
          </label>
          <label class="field"><span class="label">{t("editor.message")}</span>
            <textarea name="body" rows={10} required maxlength={MESSAGE_LIMITS.bodyMax}>{v.body ?? ""}</textarea>
            <span class="help">{t("editor.help_short")}</span>
          </label>
          <div class="actions actions-end"><a class="btn btn-ghost" href="/messages">{t("editor.cancel")}</a><button class="btn btn-primary">{t("messages.send")}</button></div>
        </form>
      </div>
    ), { status, noindex: true });
  };

  app.get("/messages/new", (c) => {
    const u = Number(c.req.query("u") ?? 0);
    const to = c.req.query("to") ?? (u ? getUser(ctx, u)?.username ?? "" : "");
    return composePage(c, { to });
  });

  app.post("/messages/new", async (c) => {
    const user = c.var.user as User;
    const b = await c.req.parseBody();
    const v = { to: str(b.to), subject: str(b.subject), body: str(b.body) };
    if (!limiter.hit(`pm:${user.id}`, 20, 3600)) return composePage(c, { ...v, error: c.var.t("err.rate_limited") }, 429);
    try {
      const m = sendMessage(ctx, user, "web", { to: v.to.split(/[,;]+/), subject: v.subject, body: v.body });
      return c.redirect(`/messages/${m.id}?notice=messages.sent_note#m${m.id}`);
    } catch (e) {
      return composePage(c, { ...v, error: errText(c, e) }, e instanceof ForumError ? e.status : 500);
    }
  });

  const threadPage = (c: C, id: number, v: { body?: string; error?: string | null } = {}, status = 200) => {
    const t = c.var.t;
    const user = c.var.user as User;
    const conv = conversation(ctx, user, id);
    const last = conv.messages[conv.messages.length - 1];
    const others = conv.participants.filter((p) => p.id !== user.id);
    return c.var.render(conv.subject, (
      <>
        <PageHead title={conv.subject} eyebrow={<a href="/messages">{t("messages.title")}</a>}
          sub={t("messages.between", { names: [user.username, ...others.map((p) => p.username)].join(", ") })} />
        <div class="msg-thread">
          {conv.messages.map((m) => (
            <article class={`msg${m.sender_id === user.id ? " mine" : ""}`} id={`m${m.id}`}>
              <header class="msg-head">
                <Avatar name={m.sender_name} size={28} file={m.sender_id ? ctx.db.value<string>("SELECT avatar FROM users WHERE id = ?", m.sender_id) : null} />
                <div class="grow">
                  <UserLink id={m.sender_id} name={m.sender_name} /> <span class="muted small">→ {m.recipients}</span>
                  <div class="muted small"><Time c={c} ts={m.created_at} /></div>
                </div>
                <form method="post" action={`/messages/${m.id}/delete`} class="js-confirm" data-confirm={t("messages.delete_confirm")}>
                  <Hidden c={c} /><button class="act act-quiet" title={t("topic.delete")}><Icon name="trash" /></button>
                </form>
              </header>
              <div class="prose"><Html html={m.html} /></div>
            </article>
          ))}
        </div>
        {last && others.length > 0 && (
          <section class="reply" id="reply">
            <h2 class="reply-title">{t("messages.reply")}</h2>
            <ErrorBox message={v.error} />
            <form method="post" action={`/messages/${last.id}/reply`} class="card">
              <Hidden c={c} />
              <textarea name="body" rows={6} required maxlength={MESSAGE_LIMITS.bodyMax}>{v.body ?? ""}</textarea>
              <div class="actions actions-end">
                <a class="btn btn-ghost" href={`/messages/${last.id}/reply?quote=1#reply`}>{t("topic.quote")}</a>
                <button class="btn btn-primary">{t("messages.send")}</button>
              </div>
            </form>
          </section>
        )}
      </>
    ), { status, noindex: true });
  };

  app.get("/messages/:id{[0-9]+}", (c) => threadPage(c, Number(c.req.param("id"))));

  app.get("/messages/:id{[0-9]+}/reply", (c) => {
    const id = Number(c.req.param("id"));
    const conv = conversation(ctx, c.var.user, id);
    const m = conv.messages.find((x) => x.id === id) ?? conv.messages[conv.messages.length - 1];
    return threadPage(c, id, { body: m && c.req.query("quote") ? quoteMarkdown(m.sender_name, m.body) : "" });
  });

  app.post("/messages/:id{[0-9]+}/reply", async (c) => {
    const user = c.var.user as User;
    const id = Number(c.req.param("id"));
    const b = await c.req.parseBody();
    if (!limiter.hit(`pm:${user.id}`, 20, 3600)) return threadPage(c, id, { body: str(b.body), error: c.var.t("err.rate_limited") }, 429);
    try {
      const m = sendMessage(ctx, user, "web", { replyTo: id, body: str(b.body) });
      return c.redirect(`/messages/${m.id}#m${m.id}`);
    } catch (e) {
      return threadPage(c, id, { body: str(b.body), error: errText(c, e) }, e instanceof ForumError ? e.status : 500);
    }
  });

  app.post("/messages/:id{[0-9]+}/delete", (c) => {
    deleteMessage(ctx, c.var.user, Number(c.req.param("id")));
    return c.redirect("/messages?notice=messages.deleted");
  });

  return app;
}

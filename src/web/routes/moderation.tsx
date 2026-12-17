import { Hono } from "hono";
import { approvePost, getPost, listReports, moderationQueue, rejectPost, resolveReport, restorePost } from "../../forum/content.js";
import { ForumError, isMod, type Ctx } from "../../forum/types.js";
import { moderatesAnything } from "../../forum/access.js";
import { postPath, topicPath } from "../../forum/urls.js";
import type { AppEnv } from "../env.js";
import { Empty, Html, PageHead } from "../components.js";
import { Avatar, Icon } from "../icons.js";
import { Badges, Hidden, Time, UserLink } from "../layout.js";

export function moderationRoutes(ctx: Ctx) {
  const app = new Hono<AppEnv>();

  app.use("/moderation/*", async (c, next) => {
    if (!moderatesAnything(ctx, c.var.user)) throw new ForumError(c.var.user ? "forbidden" : "unauthorized", c.var.user ? "forbidden" : "login_required");
    await next();
  });
  app.use("/moderation", async (c, next) => {
    if (!moderatesAnything(ctx, c.var.user)) throw new ForumError(c.var.user ? "forbidden" : "unauthorized", c.var.user ? "forbidden" : "login_required");
    await next();
  });

  app.get("/moderation", (c) => {
    const t = c.var.t;
    const all = moderationQueue(ctx, c.var.user);
    const queue = all.filter((p) => !p.spam_reasons);
    const caught = all.filter((p) => p.spam_reasons);
    const reports = listReports(ctx, c.var.user, true) as any[];
    const reasons = (json: string | null | undefined): string[] => {
      try { return JSON.parse(json ?? "[]"); } catch { return []; }
    };
    return c.var.render(t("mod.title"), (
      <>
        <PageHead title={t("mod.title")} sub={t("mod.sub")} />
        <section class="section">
          <div class="section-head"><h2 class="section-title">{t("mod.queue")} <span class="count-pill">{queue.length}</span></h2></div>
          {queue.length === 0 && <Empty icon="checkCircle">{t("mod.queue_empty")}</Empty>}
          <div class="mod-list">
            {queue.map((p) => (
              <article class="mod-item" id={`p${p.id}`}>
                <header class="mod-item-head">
                  <Avatar name={p.author_name} size={36} />
                  <div class="grow">
                    <div class="post-who"><UserLink id={p.user_id} name={p.author_name} /><Badges c={c} role={p.author_role} staff={p.author_staff} /><span class="muted small">{t("mod.member_since")} <Time c={c} ts={p.author_since} /></span></div>
                    <div class="muted small">
                      {p.is_first ? <span class="chip chip-accent">{t("mod.new_topic")}</span> : <span>{t("mod.reply_in")}</span>}{" "}
                      <a href={topicPath({ id: p.topic_id, slug: p.topic_slug })}>{p.subject}</a> · <Time c={c} ts={p.created_at} />
                      {p.ip && <> · {p.ip}</>}
                    </div>
                  </div>
                </header>
                <div class="prose"><Html html={p.html} /></div>
                <footer class="mod-actions">
                  <form method="post" action={`/moderation/post/${p.id}/approve`}><Hidden c={c} /><button class="btn btn-primary btn-sm"><Icon name="check" />{t("post.approve")}</button></form>
                  <form method="post" action={`/moderation/post/${p.id}/reject`}><Hidden c={c} /><button class="btn btn-secondary btn-sm">{t("post.reject")}</button></form>
                  <form method="post" action={`/moderation/post/${p.id}/spam`}><Hidden c={c} /><button class="btn btn-secondary btn-sm danger-text"><Icon name="x" />{t("post.spam")}</button></form>
                </footer>
              </article>
            ))}
          </div>
        </section>
        {caught.length > 0 && (
          <section class="section">
            <div class="section-head">
              <h2 class="section-title">{t("mod.caught")} <span class="count-pill">{caught.length}</span></h2>
              {isMod(c.var.user) && <form method="post" action="/moderation/caught/purge" class="js-confirm" data-confirm={t("mod.caught_purge_confirm", { n: caught.length })}>
                <Hidden c={c} /><button class="btn btn-secondary btn-sm danger-text"><Icon name="trash" />{t("mod.caught_purge")}</button>
              </form>}
            </div>
            <p class="muted small">{t("mod.caught_sub")}</p>
            <div class="mod-list">
              {caught.map((p) => (
                <details class="mod-item mod-caught" id={`p${p.id}`}>
                  <summary class="mod-item-head">
                    <Avatar name={p.author_name} size={28} />
                    <div class="grow">
                      <div class="post-who"><UserLink id={p.user_id} name={p.author_name} /><span class="muted small">{p.subject} · <Time c={c} ts={p.created_at} />{p.ip && <> · {p.ip}</>}</span></div>
                      <div class="muted small">{reasons(p.spam_reasons).join(" · ")}</div>
                    </div>
                  </summary>
                  <div class="prose"><Html html={p.html} /></div>
                  <footer class="mod-actions">
                    <form method="post" action={`/moderation/post/${p.id}/spam`}><Hidden c={c} /><button class="btn btn-secondary btn-sm danger-text"><Icon name="x" />{t("post.spam")}</button></form>
                    <form method="post" action={`/moderation/post/${p.id}/approve`}><Hidden c={c} /><button class="btn btn-ghost btn-sm"><Icon name="check" />{t("mod.not_spam")}</button></form>
                  </footer>
                </details>
              ))}
            </div>
          </section>
        )}
        <section class="section">
          <div class="section-head"><h2 class="section-title">{t("mod.reports")} <span class="count-pill">{reports.length}</span></h2></div>
          {reports.length === 0 && <Empty icon="flag">{t("mod.reports_empty")}</Empty>}
          <div class="mod-list">
            {reports.map((r) => (
              <article class="mod-item">
                <header class="mod-item-head">
                  <span class="mod-flag"><Icon name="flag" /></span>
                  <div class="grow">
                    <a href={postPath(r.post_id)} class="mod-title">{r.subject}</a>
                    <div class="muted small">{t("mod.post_by", { name: r.author_name })} {r.post_status !== "visible" && <span class="chip">{r.post_status}</span>}</div>
                  </div>
                </header>
                <blockquote class="quote-card"><strong>{r.reporter ?? "?"} · <Time c={c} ts={r.created_at} /></strong><span>{r.reason}</span></blockquote>
                <footer class="mod-actions">
                  <a class="btn btn-secondary btn-sm" href={postPath(r.post_id)}>{t("mod.open_post")}<Icon name="arrowRight" /></a>
                  <form method="post" action={`/moderation/report/${r.id}/resolve`}><Hidden c={c} /><button class="btn btn-ghost btn-sm">{t("mod.resolve")}</button></form>
                </footer>
              </article>
            ))}
          </div>
        </section>
      </>
    ), { noindex: true });
  });

  const back = (c: any, fallback = "/moderation") => {
    const ref = c.req.header("referer");
    try {
      if (ref && new URL(ref).host === new URL(c.req.url).host) return c.redirect(ref);
    } catch { /* ignore */ }
    return c.redirect(fallback);
  };

  app.post("/moderation/post/:id/approve", (c) => {
    approvePost(ctx, c.var.user, "web", Number(c.req.param("id")));
    return back(c);
  });
  app.post("/moderation/post/:id/reject", (c) => {
    rejectPost(ctx, c.var.user, "web", Number(c.req.param("id")));
    return back(c);
  });
  app.post("/moderation/post/:id/spam", (c) => {
    rejectPost(ctx, c.var.user, "web", Number(c.req.param("id")), { spam: true, banAuthor: true });
    return c.redirect("/moderation");
  });
  app.post("/moderation/post/:id/restore", (c) => {
    const id = Number(c.req.param("id"));
    restorePost(ctx, c.var.user, "web", id);
    getPost(ctx, c.var.user, id);
    return c.redirect(postPath(id));
  });
  app.post("/moderation/caught/purge", (c) => {
    // everything the spam filter holds: reject as spam, ban the authors and remove their other posts
    for (const p of moderationQueue(ctx, c.var.user).filter((p) => p.spam_reasons)) {
      try {
        rejectPost(ctx, c.var.user, "web", p.id, { spam: true, banAuthor: true });
      } catch (e) {
        if (!(e instanceof ForumError)) throw e; // already gone with an earlier author's purge
      }
    }
    return c.redirect("/moderation");
  });
  app.post("/moderation/report/:id/resolve", (c) => {
    resolveReport(ctx, c.var.user, "web", Number(c.req.param("id")));
    return c.redirect("/moderation");
  });

  return app;
}

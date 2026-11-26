import { Hono } from "hono";
import { approvePost, getPost, listReports, moderationQueue, rejectPost, resolveReport, restorePost } from "../../forum/content.js";
import { ForumError, isMod, type Ctx } from "../../forum/types.js";
import { postPath, topicPath } from "../../forum/urls.js";
import type { AppEnv } from "../env.js";
import { Html } from "../components.js";
import { Badges, Hidden, Time, UserLink } from "../layout.js";

export function moderationRoutes(ctx: Ctx) {
  const app = new Hono<AppEnv>();

  app.use("/moderation/*", async (c, next) => {
    if (!isMod(c.var.user)) throw new ForumError(c.var.user ? "forbidden" : "unauthorized", c.var.user ? "forbidden" : "login_required");
    await next();
  });
  app.use("/moderation", async (c, next) => {
    if (!isMod(c.var.user)) throw new ForumError(c.var.user ? "forbidden" : "unauthorized", c.var.user ? "forbidden" : "login_required");
    await next();
  });

  app.get("/moderation", (c) => {
    const t = c.var.t;
    const queue = moderationQueue(ctx, c.var.user);
    const reports = listReports(ctx, c.var.user, true) as any[];
    return c.var.render(t("mod.title"), (
      <>
        <h1>{t("mod.title")}</h1>
        <section class="card">
          <h2 class="card-title">{t("mod.queue")} ({queue.length})</h2>
          {queue.length === 0 && <p class="empty">{t("mod.queue_empty")}</p>}
          {queue.map((p) => (
            <article class="post pending" id={`p${p.id}`}>
              <aside class="post-author">
                <UserLink id={p.user_id} name={p.author_name} />
                <div class="badges"><Badges c={c} role={p.author_role} staff={p.author_staff} /></div>
                <div class="muted small"><Time c={c} ts={p.author_since} /></div>
              </aside>
              <div class="post-body">
                <header class="post-meta">
                  {p.is_first ? <strong>{t("mod.new_topic")}</strong> : <span>{t("mod.reply_in")}</span>}{" "}
                  <a href={topicPath({ id: p.topic_id, slug: p.topic_slug })}>{p.subject}</a> · <Time c={c} ts={p.created_at} />
                  {p.ip && <span class="muted small"> · {p.ip}</span>}
                </header>
                <div class="md"><Html html={p.html} /></div>
                <footer class="post-actions">
                  <form method="post" action={`/moderation/post/${p.id}/approve`} class="inline"><Hidden c={c} /><button class="button small">{t("post.approve")}</button></form>
                  <form method="post" action={`/moderation/post/${p.id}/reject`} class="inline"><Hidden c={c} /><button class="button ghost small">{t("post.reject")}</button></form>
                  <form method="post" action={`/moderation/post/${p.id}/spam`} class="inline"><Hidden c={c} /><button class="button ghost small danger">{t("post.spam")}</button></form>
                </footer>
              </div>
            </article>
          ))}
        </section>
        <section class="card">
          <h2 class="card-title">{t("mod.reports")} ({reports.length})</h2>
          {reports.length === 0 && <p class="empty">{t("mod.reports_empty")}</p>}
          <ul class="plain">
            {reports.map((r) => (
              <li class="report">
                <a href={postPath(r.post_id)}>{r.subject}</a> — {r.author_name}
                {r.post_status !== "visible" && <span class="tag">{r.post_status}</span>}
                <p class="muted small">{t("mod.reported_by", { name: r.reporter ?? "?", reason: r.reason })} · <Time c={c} ts={r.created_at} /></p>
                <form method="post" action={`/moderation/report/${r.id}/resolve`} class="inline"><Hidden c={c} /><button class="link small">{t("mod.resolve")}</button></form>
              </li>
            ))}
          </ul>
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
  app.post("/moderation/report/:id/resolve", (c) => {
    resolveReport(ctx, c.var.user, "web", Number(c.req.param("id")));
    return c.redirect("/moderation");
  });

  return app;
}

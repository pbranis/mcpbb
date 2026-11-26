import { Hono } from "hono";
import { raw } from "hono/html";
import {
  canDelete, canEdit, canMarkSolved, canReply, canStartTopic, countView, getForum, getTopic, isForumSubscribed, isSubscribed,
  listCategories, listForums, listPosts, listTopics, locatePost, markRead, recentTopics, search, stats, userPosts, type TopicRow,
} from "../../forum/content.js";
import { attachmentsFor } from "../../forum/attachments.js";
import { checkUnsubscribeSig } from "../../forum/notify.js";
import { getUser } from "../../forum/users.js";
import { ForumError, isMod, type Ctx } from "../../forum/types.js";
import { forumPath, postPath, topicPath, userPath } from "../../forum/urls.js";
import { escapeHtml } from "../../lib/text.js";
import { clampInt } from "../../lib/util.js";
import type { AppEnv, C } from "../env.js";
import { AttachmentList, Crumbs, Editor, Html } from "../components.js";
import { Badges, Hidden, Pager, Time, UserLink } from "../layout.js";

export function publicRoutes(ctx: Ctx) {
  const app = new Hono<AppEnv>();
  const perTopics = () => ctx.settings.int("topics.per_page");
  const perPosts = () => ctx.settings.int("posts.per_page");

  // ------------------------------------------------------------------ index
  app.get("/", (c) => {
    const t = c.var.t;
    const cats = listCategories(ctx);
    const s = stats(ctx);
    const recent = recentTopics(ctx, c.var.user, { limit: 8 }).topics;
    return c.var.render("", (
      <>
        <h1 class="visually-hidden">{ctx.settings.get("board.title")}</h1>
        {ctx.settings.get("board.description") && <p class="lead">{ctx.settings.get("board.description")}</p>}
        {cats.length === 0 && <p>{t("index.no_forums")}</p>}
        {cats.map((cat) => (
          <section class="card">
            {cat.name && <h2 class="card-title">{cat.name}</h2>}
            <ul class="forums">
              {cat.forums.map((f) => (
                <li class="forum-row">
                  <div class="forum-main">
                    <a class="forum-name" href={forumPath(f)}>{f.name}</a>
                    {f.description && <p class="muted">{f.description}</p>}
                  </div>
                  <div class="forum-counts">
                    <span><strong>{f.num_topics}</strong> {t("index.topics").toLowerCase()}</span>
                    <span><strong>{f.num_posts}</strong> {t("index.posts").toLowerCase()}</span>
                  </div>
                  <div class="forum-last">
                    {f.last_post_id && f.last_topic_id ? (
                      <>
                        <a href={postPath(f.last_post_id)}>{f.last_topic_subject}</a>
                        <span class="muted"> {t("index.by", { name: f.last_poster ?? "" })} · <Time c={c} ts={f.last_post_at} /></span>
                      </>
                    ) : (
                      <span class="muted">{t("index.no_posts")}</span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ))}
        {recent.length > 0 && (
          <section class="card">
            <h2 class="card-title">{t("index.recent")}</h2>
            <TopicList c={c} topics={recent} showForum />
            <p class="more"><a href="/recent">{t("nav.recent")} →</a></p>
          </section>
        )}
        <p class="stats muted">
          {t("index.stats", { topics: s.topics, posts: s.posts, members: s.members })}
          {s.newest && <> · {raw(t("index.newest", { name: `<a href="${userPath(s.newest)}">${escapeHtml(s.newest.username)}</a>` }))}</>}
        </p>
      </>
    ));
  });

  // ------------------------------------------------------------------ forum
  app.get("/forum/:id/:slug?", (c) => {
    const t = c.var.t;
    const forum = getForum(ctx, Number(c.req.param("id")));
    if (c.req.param("slug") !== forum.slug) return c.redirect(forumPath(forum) + new URL(c.req.url).search, 301);
    const page = clampInt(c.req.query("page"), 1, 100000, 1);
    const { total, topics } = listTopics(ctx, c.var.user, forum.id, page, perTopics());
    const pages = Math.max(1, Math.ceil(total / perTopics()));
    const user = c.var.user;
    return c.var.render(forum.name, (
      <>
        <Crumbs items={[{ href: "/", label: t("nav.index") }, { label: forum.name }]} />
        <div class="head-row">
          <div>
            <h1>{forum.name}</h1>
            {forum.description && <p class="muted">{forum.description}</p>}
          </div>
          <div class="head-actions">
            {canStartTopic(forum, user) && <a class="button" href={`/forum/${forum.id}/new`}>{t("forum.new_topic")}</a>}
            {!user && <a class="button" href={`/login?next=${encodeURIComponent(`/forum/${forum.id}/new`)}`}>{t("forum.new_topic")}</a>}
          </div>
        </div>
        {forum.locked ? <p class="notice">{t("forum.locked_note")}</p> : null}
        <section class="card">
          {topics.length ? <TopicList c={c} topics={topics} /> : <p class="empty">{t("forum.no_topics")}</p>}
        </section>
        <Pager c={c} page={page} pages={pages} href={(p) => `${forumPath(forum)}${p > 1 ? `?page=${p}` : ""}`} />
        <p class="small muted">
          <a href={`/forum/${forum.id}/feed.xml`}>{t("footer.feed")}</a>
          {user && (
            <>
              {" · "}
              <form method="post" action={`/forum/${forum.id}/subscribe`} class="inline">
                <Hidden c={c} />
                {isForumSubscribed(ctx, user.id, forum.id) ? (
                  <button class="link" name="on" value="0">{t("forum.unsubscribe")}</button>
                ) : (
                  <button class="link" name="on" value="1">{t("forum.subscribe")}</button>
                )}
              </form>
            </>
          )}
        </p>
      </>
    ));
  });

  // ------------------------------------------------------------------ topic
  app.get("/topic/:id/:slug?", (c) => {
    const t = c.var.t;
    const user = c.var.user;
    const topic = getTopic(ctx, user, Number(c.req.param("id")));
    const page = clampInt(c.req.query("page"), 1, 100000, 1);
    if (c.req.param("slug") !== topic.slug) return c.redirect(topicPath(topic, page), 301);
    const forum = getForum(ctx, topic.forum_id);
    const { total, posts } = listPosts(ctx, user, topic.id, page, perPosts());
    const pages = Math.max(1, Math.ceil(total / perPosts()));
    if (page > pages) return c.redirect(topicPath(topic, pages));
    const files = attachmentsFor(ctx, posts.map((p) => p.id));
    if (page === 1) countView(ctx, topic.id);
    if (user && posts.length) markRead(ctx, user.id, topic.id, posts[posts.length - 1].id);
    const solved = topic.solved_post_id ? ctx.db.get<{ id: number; author_name: string }>("SELECT id, author_name FROM posts WHERE id = ?", topic.solved_post_id) : null;
    const mod = isMod(user);
    const forums = mod ? listForums(ctx) : [];
    return c.var.render(topic.subject + (page > 1 ? ` (${page})` : ""), (
      <>
        <Crumbs items={[{ href: "/", label: t("nav.index") }, { href: forumPath(forum), label: forum.name }, { label: topic.subject }]} />
        <div class="head-row">
          <h1>
            {topic.subject}
            {topic.solved_post_id ? <span class="tag solved">{t("forum.solved")}</span> : null}
            {topic.closed ? <span class="tag">{t("forum.closed")}</span> : null}
          </h1>
        </div>
        {topic.status === "deleted" && <p class="notice bad">{t("topic.deleted_note")}</p>}
        {topic.status === "pending" && <p class="notice">{t("topic.pending_note")}</p>}
        {solved && page === 1 && (
          <p class="notice ok"><a href={postPath(solved.id)}>{t("topic.solved_by", { name: solved.author_name })}</a></p>
        )}
        <Pager c={c} page={page} pages={pages} href={(p) => topicPath(topic, p)} />
        <div class="posts">
          {posts.map((p, i) => {
            const n = (page - 1) * perPosts() + i + 1;
            return (
              <article class={`post${p.status === "pending" ? " pending" : ""}${p.id === topic.solved_post_id ? " solution" : ""}`} id={`p${p.id}`}>
                <aside class="post-author">
                  <UserLink id={p.user_id} name={p.author_name} />
                  <div class="badges"><Badges c={c} role={p.author_role} staff={p.author_staff} /></div>
                  {p.author_title && <div class="muted small">{p.author_title}</div>}
                  {p.author_posts !== null && <div class="muted small">{t("topic.posts_count", { n: p.author_posts })}</div>}
                </aside>
                <div class="post-body">
                  <header class="post-meta">
                    <a href={postPath(p.id)} class="muted">#{n}</a> · <Time c={c} ts={p.created_at} />
                    {p.via === "mcp" && <span class="muted"> · {t("topic.via_mcp")}</span>}
                    {p.id === topic.solved_post_id && <span class="tag solved">{t("topic.solution")}</span>}
                  </header>
                  {p.status === "pending" && <p class="notice small">{t("topic.pending_note")}</p>}
                  <div class="md"><Html html={p.html} /></div>
                  <AttachmentList c={c} list={files.get(p.id)} />
                  {p.edited_at && p.edited_by && <p class="muted small">{t("topic.edited", { name: p.edited_by, date: "" })}<Time c={c} ts={p.edited_at} /></p>}
                  <footer class="post-actions">
                    {canReply(topic, forum, user) && p.status === "visible" && (
                      <a href={`/topic/${topic.id}/reply?quote=${p.id}`} class="js-quote" data-post={p.id} data-author={p.author_name}>{t("topic.quote")}</a>
                    )}
                    {canEdit(ctx, p, topic, user) && <a href={`/post/${p.id}/edit`}>{t("topic.edit")}</a>}
                    {canDelete(p, topic, user) && (
                      <form method="post" action={`/post/${p.id}/delete`} class="inline js-confirm" data-confirm={p.id === topic.first_post_id ? t("topic.delete_topic_confirm") : t("topic.delete_confirm")}>
                        <Hidden c={c} /><button class="link">{t("topic.delete")}</button>
                      </form>
                    )}
                    {canMarkSolved(topic, user) && p.id !== topic.first_post_id && p.status === "visible" && (
                      <form method="post" action={`/topic/${topic.id}/solved`} class="inline">
                        <Hidden c={c} />
                        {p.id === topic.solved_post_id
                          ? <button class="link" name="post" value="">{t("topic.unmark_solution")}</button>
                          : <button class="link" name="post" value={String(p.id)}>{t("topic.mark_solution")}</button>}
                      </form>
                    )}
                    {mod && p.status === "pending" && (
                      <>
                        <form method="post" action={`/moderation/post/${p.id}/approve`} class="inline"><Hidden c={c} /><button class="link">{t("post.approve")}</button></form>
                        <form method="post" action={`/moderation/post/${p.id}/spam`} class="inline"><Hidden c={c} /><button class="link danger">{t("post.spam")}</button></form>
                      </>
                    )}
                    {user && p.user_id !== user.id && p.status === "visible" && (
                      <a href={`/post/${p.id}/report`} class="muted">{t("topic.report")}</a>
                    )}
                  </footer>
                </div>
              </article>
            );
          })}
        </div>
        <Pager c={c} page={page} pages={pages} href={(p) => topicPath(topic, p)} />
        {mod && (
          <details class="card mod-tools">
            <summary>{t("topic.moderate")}</summary>
            <form method="post" action={`/topic/${topic.id}/moderate`} class="row-form">
              <Hidden c={c} />
              <button class="button ghost small" name="closed" value={topic.closed ? "0" : "1"}>{topic.closed ? t("topic.open") : t("topic.close")}</button>
              <button class="button ghost small" name="sticky" value={topic.sticky ? "0" : "1"}>{topic.sticky ? t("topic.unstick") : t("topic.stick")}</button>
              <label class="small">{t("topic.move")}{" "}
                <select name="forum_id">
                  {forums.map((f) => <option value={String(f.id)} selected={f.id === topic.forum_id}>{f.name}</option>)}
                </select>
              </label>
              <button class="button ghost small" name="move" value="1">OK</button>
              {topic.status === "deleted" && topic.first_post_id && (
                <button class="button ghost small" formaction={`/moderation/post/${topic.first_post_id}/restore`}>{t("post.restore")}</button>
              )}
            </form>
          </details>
        )}
        {topic.closed && !mod ? <p class="notice">{t("topic.closed_note")}</p> : null}
        {canReply(topic, forum, user) && page === pages && (
          <section class="card" id="reply">
            <h2 class="card-title">{t("topic.reply")}</h2>
            <Editor ctx={ctx} c={c} action={`/topic/${topic.id}/reply`} submit={t("editor.submit")} />
          </section>
        )}
        {!user && (
          <p class="notice">
            {raw(t("topic.login_to_reply", {
              login: `<a href="/login?next=${encodeURIComponent(topicPath(topic, page))}">${escapeHtml(t("nav.login").toLowerCase())}</a>`,
              register: `<a href="/register">${escapeHtml(t("nav.register").toLowerCase())}</a>`,
            }))}
          </p>
        )}
        <p class="small muted">
          <a href={`/topic/${topic.id}/feed.xml`}>{t("footer.feed")}</a>
          {user && (
            <>
              {" · "}
              <form method="post" action={`/topic/${topic.id}/subscribe`} class="inline">
                <Hidden c={c} />
                {isSubscribed(ctx, user.id, topic.id)
                  ? <button class="link" name="on" value="0">{t("topic.unsubscribe")}</button>
                  : <button class="link" name="on" value="1">{t("topic.subscribe")}</button>}
              </form>
            </>
          )}
        </p>
      </>
    ));
  });

  app.get("/post/:id", (c) => {
    const { topic, page } = locatePost(ctx, c.var.user, Number(c.req.param("id")), perPosts());
    return c.redirect(`${topicPath(topic, page)}#p${c.req.param("id")}`);
  });

  // ------------------------------------------------------------------ lists
  const listPage = (kind: "recent" | "unanswered") => (c: C) => {
    const t = c.var.t;
    const page = clampInt(c.req.query("page"), 1, 10000, 1);
    const { total, topics } = recentTopics(ctx, c.var.user, { limit: perTopics(), offset: (page - 1) * perTopics(), unanswered: kind === "unanswered" });
    const title = t(kind === "recent" ? "recent.title" : "unanswered.title");
    return c.var.render(title, (
      <>
        <h1>{title}</h1>
        <section class="card">{topics.length ? <TopicList c={c} topics={topics} showForum /> : <p class="empty">—</p>}</section>
        <Pager c={c} page={page} pages={Math.max(1, Math.ceil(total / perTopics()))} href={(p) => `/${kind}${p > 1 ? `?page=${p}` : ""}`} />
      </>
    ));
  };
  app.get("/recent", listPage("recent"));
  app.get("/unanswered", listPage("unanswered"));

  // ------------------------------------------------------------------ search
  app.get("/search", (c) => {
    const t = c.var.t;
    const q = (c.req.query("q") ?? "").slice(0, 200);
    const forumId = clampInt(c.req.query("forum"), 0, 1e9, 0) || undefined;
    const author = (c.req.query("author") ?? "").trim().slice(0, 50) || undefined;
    const topicsOnly = c.req.query("topics") === "1";
    const page = clampInt(c.req.query("page"), 1, 1000, 1);
    const per = 20;
    const result = q ? search(ctx, c.var.user, q, { forumId, author, topicsOnly, limit: per, offset: (page - 1) * per }) : null;
    const forums = listForums(ctx);
    const qs = (p: number) => `/search?${new URLSearchParams({ q, ...(forumId ? { forum: String(forumId) } : {}), ...(author ? { author } : {}), ...(topicsOnly ? { topics: "1" } : {}), ...(p > 1 ? { page: String(p) } : {}) })}`;
    return c.var.render(q ? `${t("search.title")}: ${q}` : t("search.title"), (
      <>
        <h1>{t("search.title")}</h1>
        <form class="search-form card" method="get" action="/search">
          <input type="search" name="q" value={q} placeholder={t("search.placeholder")} autofocus />
          <select name="forum">
            <option value="">{t("search.all_forums")}</option>
            {forums.map((f) => <option value={String(f.id)} selected={f.id === forumId}>{f.name}</option>)}
          </select>
          <input type="text" name="author" value={author ?? ""} placeholder={t("search.author")} />
          <label class="small"><input type="checkbox" name="topics" value="1" checked={topicsOnly} /> {t("search.topics_only")}</label>
          <button class="button" type="submit">{t("search.button")}</button>
        </form>
        {result && (
          <>
            <p class="muted">{t("search.results", { n: result.total })}</p>
            {result.hits.length === 0 && <p>{t("search.no_results")}</p>}
            <ol class="hits">
              {result.hits.map((h) => (
                <li class="hit">
                  <a href={postPath(h.post_id)} class="hit-title">{h.subject}</a>
                  <p class="snippet">{raw(escapeHtml(h.snippet).replace(/\u0002/g, "<mark>").replace(/\u0003/g, "</mark>"))}</p>
                  <p class="muted small">{h.author_name} · <Time c={c} ts={h.created_at} /></p>
                </li>
              ))}
            </ol>
            <Pager c={c} page={page} pages={Math.max(1, Math.ceil(result.total / per))} href={qs} />
          </>
        )}
      </>
    ), { noindex: true });
  });

  // ------------------------------------------------------------------ user profile (public)
  app.get("/user/:id", (c) => {
    const t = c.var.t;
    const u = getUser(ctx, Number(c.req.param("id")));
    if (!u || u.status === "deleted" || (u.status === "pending" && !isMod(c.var.user))) throw new ForumError("not_found", "user_not_found");
    const posts = userPosts(ctx, c.var.user, u.id, 20);
    const own = c.var.user?.id === u.id;
    return c.var.render(u.username, (
      <>
        <div class="head-row">
          <div>
            <h1>{u.username} <Badges c={c} role={u.role} staff={u.is_staff} /></h1>
            <p class="muted">
              {u.title && <>{u.title} · </>}
              {t("profile.member_since", { date: "" })}<Time c={c} ts={u.created_at} relative={false} /> · {t("profile.posts", { n: u.num_posts })}
              {u.status === "banned" && <> · <span class="tag">{t("admin.status.banned")}</span></>}
            </p>
          </div>
          <div class="head-actions">
            {own && <a class="button ghost" href="/settings">{t("profile.settings")}</a>}
            {isMod(c.var.user) && <a class="button ghost" href={`/admin/users/${u.id}`}>{t("topic.moderate")}</a>}
          </div>
        </div>
        <section class="card">
          <h2 class="card-title">{t("profile.recent_posts")}</h2>
          {posts.length === 0 && <p class="empty">{t("profile.no_posts")}</p>}
          <ol class="hits">
            {posts.map((p) => (
              <li class="hit">
                <a href={postPath(p.id)} class="hit-title">{p.subject}</a>
                <p class="snippet">{excerptOf(p.body)}</p>
                <p class="muted small"><Time c={c} ts={p.created_at} /></p>
              </li>
            ))}
          </ol>
        </section>
      </>
    ), { noindex: u.num_posts === 0 });
  });

  // ------------------------------------------------------------------ unsubscribe from email links
  app.get("/unsubscribe", (c) => {
    const t = c.var.t;
    const k = c.req.query("k") === "f" ? "f" : "t";
    const u = Number(c.req.query("u")), i = Number(c.req.query("i"));
    if (!checkUnsubscribeSig(ctx, k, u, i, c.req.query("s") ?? "")) throw new ForumError("invalid", "token_invalid");
    if (k === "t") ctx.db.run("DELETE FROM subscriptions WHERE user_id = ? AND topic_id = ?", u, i);
    else ctx.db.run("DELETE FROM forum_subscriptions WHERE user_id = ? AND forum_id = ?", u, i);
    return c.var.render(t("nav.index"), <p class="notice ok">{t(k === "t" ? "unsubscribe.done" : "unsubscribe.forum_done")}</p>, { noindex: true });
  });
  // RFC 8058 one-click unsubscribe
  app.post("/unsubscribe", (c) => {
    const k = c.req.query("k") === "f" ? "f" : "t";
    const u = Number(c.req.query("u")), i = Number(c.req.query("i"));
    if (!checkUnsubscribeSig(ctx, k, u, i, c.req.query("s") ?? "")) return c.text("invalid", 400);
    if (k === "t") ctx.db.run("DELETE FROM subscriptions WHERE user_id = ? AND topic_id = ?", u, i);
    else ctx.db.run("DELETE FROM forum_subscriptions WHERE user_id = ? AND forum_id = ?", u, i);
    return c.text("ok");
  });

  return app;
}

function excerptOf(body: string): string {
  const s = body.replace(/```[\s\S]*?```/g, " ").replace(/^>.*$/gm, "").replace(/[*_`#>\[\]()!]/g, "").replace(/\s+/g, " ").trim();
  return s.length > 220 ? s.slice(0, 219) + "…" : s;
}

export function TopicList({ c, topics, showForum }: { c: C; topics: TopicRow[]; showForum?: boolean }) {
  const t = c.var.t;
  return (
    <ul class="topics">
      {topics.map((tp) => (
        <li class={`topic-row${tp.unread ? " unread" : ""}${tp.sticky ? " sticky" : ""}`}>
          <div class="topic-main">
            <a class="topic-title" href={topicPath(tp)}>{tp.subject}</a>
            <span class="tags">
              {tp.sticky ? <span class="tag">{t("forum.sticky")}</span> : null}
              {tp.solved_post_id ? <span class="tag solved">{t("forum.solved")}</span> : null}
              {tp.closed ? <span class="tag">{t("forum.closed")}</span> : null}
              {tp.status === "pending" ? <span class="tag warn">{t("forum.pending")}</span> : null}
            </span>
            <div class="muted small">
              {tp.author_name}
              {showForum && tp.forum_name && <> · {tp.forum_name}</>}
            </div>
          </div>
          <div class="topic-counts">
            <span class="muted">{t("forum.replies_n", { n: tp.num_replies })}</span>
          </div>
          <div class="topic-last small">
            {tp.last_post_id ? <a href={postPath(tp.last_post_id)}><Time c={c} ts={tp.last_post_at} /></a> : <Time c={c} ts={tp.last_post_at} />}
            <div class="muted">{tp.last_poster}</div>
          </div>
        </li>
      ))}
    </ul>
  );
}

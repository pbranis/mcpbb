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
import { excerpt } from "../../lib/markdown.js";
import { escapeHtml } from "../../lib/text.js";
import { clampInt } from "../../lib/util.js";
import type { AppEnv, C } from "../env.js";
import { AttachmentList, Crumbs, Editor, Empty, Html, PageHead } from "../components.js";
import { Badges, Callout, compactNumber, Hidden, Pager, Time, UserLink } from "../layout.js";
import { Avatar, hueOf, Icon } from "../icons.js";

export function publicRoutes(ctx: Ctx) {
  const app = new Hono<AppEnv>();
  const perTopics = () => ctx.settings.int("topics.per_page");
  const perPosts = () => ctx.settings.int("posts.per_page");

  // ------------------------------------------------------------------ index
  app.get("/", (c) => {
    const t = c.var.t;
    const cats = listCategories(ctx);
    const s = stats(ctx);
    const recent = recentTopics(ctx, c.var.user, { limit: 10 }).topics;
    return c.var.render("", (
      <>
        <PageHead title={ctx.settings.get("board.title")} sub={ctx.settings.get("board.description") || undefined} />
        <div class="stat-strip">
          <span><Icon name="hash" /><strong>{compactNumber(c.var.locale, s.topics)}</strong> {t("index.topics").toLowerCase()}</span>
          <span><Icon name="message" /><strong>{compactNumber(c.var.locale, s.posts)}</strong> {t("index.posts").toLowerCase()}</span>
          <span><Icon name="users" /><strong>{compactNumber(c.var.locale, s.members)}</strong> {t("index.members")}</span>
          {s.newest && <span class="hide-sm">{raw(t("index.newest", { name: `<a href="${userPath(s.newest)}">${escapeHtml(s.newest.username)}</a>` }))}</span>}
        </div>
        {cats.length === 0 && <Empty icon="grid">{t("index.no_forums")}</Empty>}
        {cats.map((cat) => (
          <section class="section">
            {cat.name && <h2 class="section-title">{cat.name}</h2>}
            <div class="forum-grid">
              {cat.forums.map((f) => (
                <article class="forum-card">
                  <span class="forum-icon" style={`--h:${hueOf(f.name)}`} aria-hidden="true">{f.name.slice(0, 1)}</span>
                  <div class="forum-card-body">
                    <h3><a href={forumPath(f)} class="stretched">{f.name}</a></h3>
                    {f.description && <p class="forum-desc">{f.description}</p>}
                    <div class="forum-stats">
                      <span><strong>{compactNumber(c.var.locale, f.num_topics)}</strong> {t("index.topics").toLowerCase()}</span>
                      <span><strong>{compactNumber(c.var.locale, f.num_posts)}</strong> {t("index.posts").toLowerCase()}</span>
                    </div>
                    {f.last_post_id && f.last_topic_id ? (
                      <div class="forum-last">
                        <Avatar name={f.last_poster ?? "?"} size={20} />
                        <a href={postPath(f.last_post_id)} class="truncate">{f.last_topic_subject}</a>
                        <span class="muted nowrap"><Time c={c} ts={f.last_post_at} /></span>
                      </div>
                    ) : (
                      <div class="forum-last muted">{t("index.no_posts")}</div>
                    )}
                  </div>
                </article>
              ))}
            </div>
          </section>
        ))}
        {recent.length > 0 && (
          <section class="section">
            <div class="section-head">
              <h2 class="section-title">{t("index.recent")}</h2>
              <a href="/recent" class="link-more">{t("nav.recent")}<Icon name="arrowRight" /></a>
            </div>
            <TopicList c={c} topics={recent} showForum header />
          </section>
        )}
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
    const newTopicHref = user ? `/forum/${forum.id}/new` : `/login?next=${encodeURIComponent(`/forum/${forum.id}/new`)}`;
    return c.var.render(forum.name + (page > 1 ? ` (${page})` : ""), (
      <>
        <Crumbs items={[{ href: "/", label: t("nav.index") }, { label: forum.name }]} />
        <PageHead
          title={forum.name}
          sub={forum.description || undefined}
          actions={
            <>
              {user && (
                <form method="post" action={`/forum/${forum.id}/subscribe`}>
                  <Hidden c={c} />
                  {isForumSubscribed(ctx, user.id, forum.id)
                    ? <button class="btn btn-secondary" name="on" value="0" title={t("forum.unsubscribe")}><Icon name="bellOff" /><span class="hide-sm">{t("forum.unsubscribe_short")}</span></button>
                    : <button class="btn btn-secondary" name="on" value="1" title={t("forum.subscribe")}><Icon name="bell" /><span class="hide-sm">{t("forum.subscribe_short")}</span></button>}
                </form>
              )}
              {(!user || canStartTopic(forum, user)) && <a class="btn btn-primary" href={newTopicHref}><Icon name="plus" />{t("forum.new_topic")}</a>}
            </>
          }
        />
        {forum.locked ? <Callout kind="info">{t("forum.locked_note")}</Callout> : null}
        {topics.length ? <TopicList c={c} topics={topics} header /> : <Empty>{t("forum.no_topics")}</Empty>}
        <Pager c={c} page={page} pages={pages} href={(p) => `${forumPath(forum)}${p > 1 ? `?page=${p}` : ""}`} />
        <p class="page-foot"><a href={`/forum/${forum.id}/feed.xml`}><Icon name="rss" />{t("footer.feed")}</a></p>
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
    const solved = topic.solved_post_id
      ? ctx.db.get<{ id: number; author_name: string; body: string }>("SELECT id, author_name, body FROM posts WHERE id = ? AND status = 'visible'", topic.solved_post_id)
      : null;
    const participants = ctx.db.all<{ author_name: string; user_id: number | null; n: number }>(
      "SELECT author_name, MAX(user_id) AS user_id, COUNT(*) AS n FROM posts WHERE topic_id = ? AND status = 'visible' GROUP BY author_name ORDER BY n DESC, MIN(id) LIMIT 10",
      topic.id,
    );
    const mod = isMod(user);
    const forums = mod ? listForums(ctx) : [];
    const subscribed = user ? isSubscribed(ctx, user.id, topic.id) : false;
    const replyable = canReply(topic, forum, user);
    return c.var.render(topic.subject + (page > 1 ? ` (${page})` : ""), (
      <>
        <Crumbs items={[{ href: "/", label: t("nav.index") }, { href: forumPath(forum), label: forum.name }]} />
        <div class="topic-layout">
          <div class="topic-main">
            <header class="topic-head">
              <h1>{topic.subject}</h1>
              <div class="topic-meta">
                {topic.solved_post_id ? <span class="chip chip-ok"><Icon name="checkCircle" size={13} />{t("forum.solved")}</span> : null}
                {topic.sticky ? <span class="chip chip-warn"><Icon name="pin" size={13} />{t("forum.sticky")}</span> : null}
                {topic.closed ? <span class="chip"><Icon name="lock" size={13} />{t("forum.closed")}</span> : null}
                <a href={forumPath(forum)} class="chip chip-forum" style={`--h:${hueOf(forum.name)}`}>{forum.name}</a>
                <span class="muted">{t("forum.started_by", { name: topic.author_name })} · <Time c={c} ts={topic.created_at} /></span>
              </div>
            </header>
            {topic.status === "deleted" && <Callout kind="bad">{t("topic.deleted_note")}</Callout>}
            {topic.status === "pending" && <Callout kind="warn">{t("topic.pending_note")}</Callout>}
            {solved && page === 1 && (
              <a class="solution-card" href={postPath(solved.id)}>
                <span class="solution-icon"><Icon name="checkCircle" size={20} /></span>
                <span class="solution-text">
                  <strong>{t("topic.solved_by", { name: solved.author_name })}</strong>
                  <span class="muted">{excerpt(solved.body, 160)}</span>
                </span>
                <Icon name="arrowRight" />
              </a>
            )}
            <Pager c={c} page={page} pages={pages} href={(p) => topicPath(topic, p)} />
            <div class="posts">
              {posts.map((p, i) => {
                const n = (page - 1) * perPosts() + i + 1;
                const isSolution = p.id === topic.solved_post_id;
                return (
                  <article class={`post${p.status === "pending" ? " is-pending" : ""}${isSolution ? " is-solution" : ""}${p.author_staff ? " is-staff" : ""}`} id={`p${p.id}`}>
                    <div class="post-gutter"><Avatar name={p.author_name} size={40} href={p.user_id ? userPath({ id: p.user_id }) : null} /></div>
                    <div class="post-main">
                      <header class="post-head">
                        <div class="post-who">
                          <UserLink id={p.user_id} name={p.author_name} />
                          <Badges c={c} role={p.author_role} staff={p.author_staff} />
                          {p.author_title && <span class="post-title muted">{p.author_title}</span>}
                        </div>
                        <div class="post-when">
                          {isSolution && <span class="chip chip-ok"><Icon name="check" size={12} />{t("topic.solution")}</span>}
                          {p.via === "mcp" && <span class="chip" title={t("topic.via_mcp")}><Icon name="sparkles" size={12} />MCP</span>}
                          <a href={postPath(p.id)} class="permalink muted"><Time c={c} ts={p.created_at} /></a>
                          <a href={postPath(p.id)} class="post-num muted" aria-label={`#${n}`}>#{n}</a>
                        </div>
                      </header>
                      {p.status === "pending" && <p class="pending-note"><Icon name="clock" size={14} />{t("topic.pending_note")}</p>}
                      <div class="prose"><Html html={p.html} /></div>
                      <AttachmentList c={c} list={files.get(p.id)} />
                      {p.edited_at && p.edited_by && <p class="edited muted">{t("topic.edited", { name: p.edited_by, date: "" })}<Time c={c} ts={p.edited_at} /></p>}
                      <footer class="post-actions">
                        {replyable && p.status === "visible" && (
                          <a href={`/topic/${topic.id}/reply?quote=${p.id}`} class="act js-quote" data-post={p.id} data-author={p.author_name}><Icon name="quote" />{t("topic.quote")}</a>
                        )}
                        {canMarkSolved(topic, user) && p.id !== topic.first_post_id && p.status === "visible" && (
                          <form method="post" action={`/topic/${topic.id}/solved`}>
                            <Hidden c={c} />
                            {isSolution
                              ? <button class="act" name="post" value=""><Icon name="x" />{t("topic.unmark_solution")}</button>
                              : <button class="act act-ok" name="post" value={String(p.id)}><Icon name="checkCircle" />{t("topic.mark_solution")}</button>}
                          </form>
                        )}
                        {canEdit(ctx, p, topic, user) && <a href={`/post/${p.id}/edit`} class="act"><Icon name="edit" />{t("topic.edit")}</a>}
                        {canDelete(p, topic, user) && (
                          <form method="post" action={`/post/${p.id}/delete`} class="js-confirm" data-confirm={p.id === topic.first_post_id ? t("topic.delete_topic_confirm") : t("topic.delete_confirm")}>
                            <Hidden c={c} /><button class="act act-danger"><Icon name="trash" />{t("topic.delete")}</button>
                          </form>
                        )}
                        {mod && p.status === "pending" && (
                          <>
                            <form method="post" action={`/moderation/post/${p.id}/approve`}><Hidden c={c} /><button class="act act-ok"><Icon name="check" />{t("post.approve")}</button></form>
                            <form method="post" action={`/moderation/post/${p.id}/spam`}><Hidden c={c} /><button class="act act-danger"><Icon name="x" />{t("post.spam")}</button></form>
                          </>
                        )}
                        {user && p.user_id !== user.id && p.status === "visible" && (
                          <a href={`/post/${p.id}/report`} class="act act-quiet"><Icon name="flag" />{t("topic.report")}</a>
                        )}
                      </footer>
                    </div>
                  </article>
                );
              })}
            </div>
            <Pager c={c} page={page} pages={pages} href={(p) => topicPath(topic, p)} />
            {topic.closed && !mod ? <Callout kind="info"><Icon name="lock" size={14} /> {t("topic.closed_note")}</Callout> : null}
            {replyable && page === pages && user && (
              <section class="reply-box" id="reply">
                <div class="post-gutter"><Avatar name={user.username} size={40} /></div>
                <div class="post-main">
                  <h2 class="reply-title">{t("topic.reply")}</h2>
                  <Editor ctx={ctx} c={c} action={`/topic/${topic.id}/reply`} submit={t("editor.submit")} compact />
                </div>
              </section>
            )}
            {!user && (
              <div class="join-card">
                <div>
                  <strong>{t("topic.join_title")}</strong>
                  <p class="muted">{t("topic.join_text")}</p>
                </div>
                <div class="actions">
                  <a class="btn btn-secondary" href={`/login?next=${encodeURIComponent(topicPath(topic, page) + "#reply")}`}>{t("nav.login")}</a>
                  <a class="btn btn-primary" href="/register">{t("nav.register")}</a>
                </div>
              </div>
            )}
          </div>

          <aside class="topic-aside">
            <div class="aside-card">
              {replyable && user && <a href="#reply" class="btn btn-primary btn-block"><Icon name="reply" />{t("topic.reply")}</a>}
              {user && (
                <form method="post" action={`/topic/${topic.id}/subscribe`}>
                  <Hidden c={c} />
                  {subscribed
                    ? <button class="btn btn-secondary btn-block" name="on" value="0"><Icon name="bellOff" />{t("topic.unsubscribe")}</button>
                    : <button class="btn btn-secondary btn-block" name="on" value="1"><Icon name="bell" />{t("topic.subscribe")}</button>}
                </form>
              )}
              <dl class="facts">
                <div><dt>{t("forum.replies")}</dt><dd>{compactNumber(c.var.locale, topic.num_replies)}</dd></div>
                <div><dt>{t("forum.views")}</dt><dd>{compactNumber(c.var.locale, topic.num_views)}</dd></div>
                <div><dt>{t("topic.created")}</dt><dd><Time c={c} ts={topic.created_at} /></dd></div>
                {topic.last_post_at && topic.num_replies > 0 && <div><dt>{t("topic.last_reply")}</dt><dd><Time c={c} ts={topic.last_post_at} /></dd></div>}
              </dl>
              {participants.length > 0 && (
                <div class="participants">
                  <span class="aside-label">{t("topic.participants")}</span>
                  <div class="avatar-stack">
                    {participants.map((p) => <span title={`${p.author_name} (${p.n})`}><Avatar name={p.author_name} size={28} href={p.user_id ? userPath({ id: p.user_id }) : null} /></span>)}
                  </div>
                </div>
              )}
              <a href={`/topic/${topic.id}/feed.xml`} class="aside-link"><Icon name="rss" />{t("footer.feed")}</a>
            </div>
            {mod && (
              <details class="aside-card mod-tools">
                <summary><Icon name="shield" />{t("topic.moderate")}</summary>
                <form method="post" action={`/topic/${topic.id}/moderate`} class="stack">
                  <Hidden c={c} />
                  <button class="btn btn-secondary btn-block" name="closed" value={topic.closed ? "0" : "1"}><Icon name="lock" />{topic.closed ? t("topic.open") : t("topic.close")}</button>
                  <button class="btn btn-secondary btn-block" name="sticky" value={topic.sticky ? "0" : "1"}><Icon name="pin" />{topic.sticky ? t("topic.unstick") : t("topic.stick")}</button>
                  <label class="field">
                    <span class="label">{t("topic.move")}</span>
                    <select class="input" name="forum_id">
                      {forums.map((f) => <option value={String(f.id)} selected={f.id === topic.forum_id}>{f.name}</option>)}
                    </select>
                  </label>
                  <button class="btn btn-secondary btn-block" name="move" value="1">{t("topic.move_button")}</button>
                  {topic.status === "deleted" && topic.first_post_id && (
                    <button class="btn btn-secondary btn-block" formaction={`/moderation/post/${topic.first_post_id}/restore`}>{t("post.restore")}</button>
                  )}
                </form>
              </details>
            )}
          </aside>
        </div>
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
        <PageHead title={title} sub={t(kind === "recent" ? "recent.sub" : "unanswered.sub")} />
        <nav class="seg seg-nav" aria-label={title}>
          <a href="/recent" class={`seg-btn${kind === "recent" ? " on" : ""}`}>{t("nav.recent")}</a>
          <a href="/unanswered" class={`seg-btn${kind === "unanswered" ? " on" : ""}`}>{t("nav.unanswered")}</a>
        </nav>
        {topics.length ? <TopicList c={c} topics={topics} showForum header /> : <Empty icon="checkCircle">{t("list.empty")}</Empty>}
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
    const forumName = new Map(forums.map((f) => [f.id, f.name]));
    const qs = (p: number) => `/search?${new URLSearchParams({ q, ...(forumId ? { forum: String(forumId) } : {}), ...(author ? { author } : {}), ...(topicsOnly ? { topics: "1" } : {}), ...(p > 1 ? { page: String(p) } : {}) })}`;
    return c.var.render(q ? `${t("search.title")}: ${q}` : t("search.title"), (
      <>
        <PageHead title={t("search.title")} />
        <form class="search-panel" method="get" action="/search">
          <div class="search-big">
            <Icon name="search" size={20} />
            <input type="search" name="q" value={q} placeholder={t("search.placeholder")} autofocus />
            <button class="btn btn-primary" type="submit">{t("search.button")}</button>
          </div>
          <div class="search-filters">
            <select class="input input-sm" name="forum" aria-label={t("search.all_forums")}>
              <option value="">{t("search.all_forums")}</option>
              {forums.map((f) => <option value={String(f.id)} selected={f.id === forumId}>{f.name}</option>)}
            </select>
            <input class="input input-sm" type="text" name="author" value={author ?? ""} placeholder={t("search.author")} />
            <label class="check-inline"><input type="checkbox" name="topics" value="1" checked={topicsOnly} /> {t("search.topics_only")}</label>
          </div>
        </form>
        {result && (
          <>
            <p class="result-count">{t("search.results", { n: result.total })}</p>
            {result.hits.length === 0 && <Empty icon="search">{t("search.no_results")}</Empty>}
            <ol class="hits">
              {result.hits.map((h) => (
                <li class="hit">
                  <a href={postPath(h.post_id)} class="hit-title">{h.subject}</a>
                  <p class="hit-snippet">{raw(escapeHtml(h.snippet).replace(/\u0002/g, "<mark>").replace(/\u0003/g, "</mark>"))}</p>
                  <div class="hit-meta">
                    <Avatar name={h.author_name} size={18} />
                    <span>{h.author_name}</span>
                    <span class="dot">·</span>
                    <Time c={c} ts={h.created_at} />
                    {forumName.get(h.forum_id) && <><span class="dot">·</span><span>{forumName.get(h.forum_id)}</span></>}
                  </div>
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
        <section class="profile-head">
          <Avatar name={u.username} size={72} />
          <div class="profile-text">
            <h1>{u.username} <Badges c={c} role={u.role} staff={u.is_staff} /></h1>
            <p class="muted">
              {u.title && <>{u.title} · </>}
              {t("profile.member_since", { date: "" })}<Time c={c} ts={u.created_at} relative={false} />
              {u.status === "banned" && <> · <span class="chip chip-bad">{t("admin.status.banned")}</span></>}
            </p>
            <div class="profile-stats">
              <span><strong>{compactNumber(c.var.locale, u.num_posts)}</strong> {t("index.posts").toLowerCase()}</span>
              {u.last_post_at && <span>{t("profile.last_post", { date: "" })}<Time c={c} ts={u.last_post_at} /></span>}
            </div>
          </div>
          <div class="profile-actions">
            {own && <a class="btn btn-secondary" href="/settings"><Icon name="settings" />{t("profile.settings")}</a>}
            {isMod(c.var.user) && !own && <a class="btn btn-secondary" href={`/admin/users/${u.id}`}><Icon name="shield" />{t("topic.moderate")}</a>}
          </div>
        </section>
        <section class="section">
          <h2 class="section-title">{t("profile.recent_posts")}</h2>
          {posts.length === 0 && <Empty>{t("profile.no_posts")}</Empty>}
          <ol class="hits">
            {posts.map((p) => (
              <li class="hit">
                <a href={postPath(p.id)} class="hit-title">{p.subject}</a>
                <p class="hit-snippet">{excerpt(p.body, 220)}</p>
                <div class="hit-meta"><Time c={c} ts={p.created_at} /></div>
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
    return c.var.render(t("nav.index"), <div class="narrow"><Callout kind="ok">{t(k === "t" ? "unsubscribe.done" : "unsubscribe.forum_done")}</Callout></div>, { noindex: true });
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

export function TopicList({ c, topics, showForum, header }: { c: C; topics: TopicRow[]; showForum?: boolean; header?: boolean }) {
  const t = c.var.t;
  return (
    <div class="topic-list">
      {header && (
        <div class="tl-head" aria-hidden="true">
          <span>{t("forum.topic")}</span>
          <span class="tl-num">{t("forum.replies")}</span>
          <span class="tl-num hide-sm">{t("forum.views")}</span>
          <span class="tl-act">{t("forum.activity")}</span>
        </div>
      )}
      <ul>
        {topics.map((tp) => (
          <li class={`tl-row${tp.unread ? " unread" : ""}${tp.sticky ? " sticky" : ""}`}>
            <Avatar name={tp.author_name} size={36} />
            <div class="tl-main">
              <div class="tl-title-row">
                {tp.sticky ? <Icon name="pin" size={14} class="tl-pin" /> : null}
                <a class="tl-title" href={topicPath(tp)}>{tp.subject}</a>
                {tp.solved_post_id ? <span class="chip chip-ok" title={t("forum.solved")}><Icon name="check" size={12} />{t("forum.solved")}</span> : null}
                {tp.closed ? <span class="chip" title={t("forum.closed")}><Icon name="lock" size={12} /></span> : null}
                {tp.status === "pending" ? <span class="chip chip-warn">{t("forum.pending")}</span> : null}
              </div>
              <div class="tl-meta">
                {showForum && tp.forum_name && <span class="chip chip-forum" style={`--h:${hueOf(tp.forum_name)}`}>{tp.forum_name}</span>}
                <span>{tp.author_name}</span>
                <span class="dot">·</span>
                <Time c={c} ts={tp.created_at} />
                <span class="show-sm"><span class="dot">·</span><Icon name="message" size={12} /> {tp.num_replies}</span>
              </div>
            </div>
            <div class={`tl-num${tp.num_replies === 0 ? " zero" : ""}`} title={t("forum.replies_n", { n: tp.num_replies })}>{compactNumber(c.var.locale, tp.num_replies)}</div>
            <div class="tl-num hide-sm muted">{compactNumber(c.var.locale, tp.num_views)}</div>
            <div class="tl-act">
              <a href={tp.last_post_id ? postPath(tp.last_post_id) : topicPath(tp)} title={tp.last_poster ?? ""}>
                <Time c={c} ts={tp.last_post_at} />
              </a>
              <span class="muted truncate">{tp.last_poster}</span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

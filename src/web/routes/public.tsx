import { Hono } from "hono";
import { raw } from "hono/html";
import {
  canDelete, canEdit, canMarkSolved, canReply, canStartTopic, countView, forumTrail, getForum, getTopic, isForumSubscribed, isSubscribed,
  listCategories, listForums, listPosts, listTopics, locatePost, markRead, recentTopics, search, stats, topPosters, userPosts,
  type ForumListRow, type TopicRow,
} from "../../forum/content.js";
import { canModerate, forumModerators, moderatedForumIds } from "../../forum/access.js";
import { canVote, getPoll, type Poll } from "../../forum/polls.js";
import { messagesEnabled } from "../../forum/messages.js";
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
  /** Meta description of a topic: the start of its first post (search result snippet). */
  const topicDescription = (topic: { first_post_id: number | null }, first?: { id: number; body: string }) => {
    const body = first && first.id === topic.first_post_id
      ? first.body
      : ctx.db.value<string>("SELECT body FROM posts WHERE id = ? AND status = 'visible'", topic.first_post_id ?? 0);
    return body ? excerpt(body, 160) : undefined;
  };
  const perTopics = () => ctx.settings.int("topics.per_page");
  const perPosts = () => ctx.settings.int("posts.per_page");

  // ------------------------------------------------------------------ index
  app.get("/", (c) => {
    const t = c.var.t;
    const cats = listCategories(ctx, c.var.user);
    const s = stats(ctx, c.var.user);
    const recent = recentTopics(ctx, c.var.user, { limit: 12 }).topics;
    const helpful = topPosters(ctx, 365, 6);
    const unanswered = recentTopics(ctx, c.var.user, { limit: 1, unanswered: true }).total;
    return c.var.render("", (
      <div class="with-rail">
        <div class="main-col">
          <section class="hero">
            <h1>{c.var.lx.board("board.title")}</h1>
            {c.var.lx.board("board.description") && <p class="hero-sub">{c.var.lx.board("board.description")}</p>}
            <form class="hero-search" action="/search" method="get" role="search">
              <Icon name="search" size={18} />
              <input type="search" name="q" placeholder={t("index.search_hint", { n: compactNumber(c.var.locale, s.posts) })} aria-label={t("search.placeholder")} />
              <button class="btn btn-primary" type="submit">{t("search.button")}</button>
            </form>
          </section>

          {cats.length === 0 && <Empty icon="grid">{t("index.no_forums")}</Empty>}
          {cats.map((cat) => (
            <section class="block">
              <h2 class="block-title">{(cat.id !== null && cat.name && c.var.lx.categoryName({ id: cat.id, name: cat.name })) || t("nav.index")}</h2>
              <ForumRows c={c} forums={cat.forums} />
            </section>
          ))}

          {recent.length > 0 && (
            <section class="block">
              <div class="block-head">
                <h2 class="block-title">{t("index.recent")}</h2>
                <a href="/recent" class="link-more">{t("index.see_all")}<Icon name="arrowRight" size={14} /></a>
              </div>
              <TopicList c={c} topics={recent} showForum />
            </section>
          )}
        </div>

        <aside class="rail">
          <div class="rail-block">
            <div class="rail-title">{t("index.at_a_glance")}</div>
            <dl class="numbers">
              <div><dt>{t("index.topics")}</dt><dd>{compactNumber(c.var.locale, s.topics)}</dd></div>
              <div><dt>{t("index.posts")}</dt><dd>{compactNumber(c.var.locale, s.posts)}</dd></div>
              <div><dt>{t("index.members_cap")}</dt><dd>{compactNumber(c.var.locale, s.members)}</dd></div>
            </dl>
            {unanswered > 0 && <a href="/unanswered" class="rail-link"><Icon name="message" size={15} />{t("index.unanswered_n", { n: unanswered })}<Icon name="arrowRight" size={14} /></a>}
          </div>
          {helpful.length > 0 && (
            <div class="rail-block">
              <div class="rail-title">{t("index.most_helpful")}</div>
              <ol class="people">
                {helpful.map((h) => (
                  <li>
                    <Avatar name={h.username} size={26} file={h.avatar} />
                    <a href={userPath({ id: h.user_id })} class="truncate">{h.username}</a>
                    {h.is_staff ? <span class="staff-dot" title={t("topic.staff")}><Icon name="shield" size={12} /></span> : null}
                    <span class="people-n">{h.n}</span>
                  </li>
                ))}
              </ol>
              <p class="rail-note">{t("index.most_helpful_note")}</p>
            </div>
          )}
          {c.var.user ? null : (
            <div class="rail-block rail-cta">
              <strong>{t("topic.join_title")}</strong>
              <p>{t("topic.join_text")}</p>
              <a class="btn btn-primary btn-block" href="/register">{t("nav.register")}</a>
            </div>
          )}
        </aside>
      </div>
    ), { canonical: "/" });
  });

  // ------------------------------------------------------------------ forum
  app.get("/forum/:id/:slug?", (c) => {
    const t = c.var.t;
    const user = c.var.user;
    const forum = getForum(ctx, user, Number(c.req.param("id")));
    if (c.req.param("slug") !== forum.slug) return c.redirect(forumPath(forum) + new URL(c.req.url).search, 301);
    const page = clampInt(c.req.query("page"), 1, 100000, 1);
    const { total, topics } = listTopics(ctx, user, forum.id, page, perTopics());
    const pages = Math.max(1, Math.ceil(total / perTopics()));
    const newTopicHref = user ? `/forum/${forum.id}/new` : `/login?next=${encodeURIComponent(`/forum/${forum.id}/new`)}`;
    const children = page === 1 ? findChildren(listCategories(ctx, user), forum.id) : [];
    const trail = forumTrail(ctx, forum).slice(0, -1);
    const mods = forumModerators(ctx, forum.id);
    return c.var.render(c.var.lx.forumName(forum) + (page > 1 ? ` (${page})` : ""), (
      <>
        <PageHead
          eyebrow={
            <span class="eyebrow-cat">
              <span class="cat-square" style={`--h:${hueOf(forum.name)}`}></span>
              {trail.length ? trail.map((f, i) => <>{i > 0 && " › "}<a href={forumPath(f)}>{c.var.lx.forumName(f)}</a></>) : t("nav.index")}
              {forum.access !== "public" && <span class="chip access-chip" title={t(`forum.access.${forum.access}`)}><Icon name="lock" size={12} />{t("forum.private")}</span>}
            </span>
          }
          title={c.var.lx.forumName(forum)}
          sub={c.var.lx.forumDescription(forum) || undefined}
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
              {(!user || canStartTopic(ctx, forum, user)) && <a class="btn btn-primary" href={newTopicHref}><Icon name="plus" />{t("forum.new_topic")}</a>}
            </>
          }
        />
        {forum.locked ? <Callout kind="info">{t("forum.locked_note")}</Callout> : null}
        {children.length > 0 && (
          <section class="block forum-children">
            <h2 class="block-title">{t("forum.subforums")}</h2>
            <ForumRows c={c} forums={children} />
          </section>
        )}
        {topics.length ? <TopicList c={c} topics={topics} /> : <Empty>{t("forum.no_topics")}</Empty>}
        <Pager c={c} page={page} pages={pages} href={(p) => `${forumPath(forum)}${p > 1 ? `?page=${p}` : ""}`} />
        <p class="page-foot">
          {forum.access === "public" && <a href={`/forum/${forum.id}/feed.xml`}><Icon name="rss" />{t("footer.feed")}</a>}
          {mods.length > 0 && <span class="muted"> {t("forum.moderators", { names: "" })}{mods.map((m, i) => <>{i > 0 && ", "}<a href={userPath(m)}>{m.username}</a></>)}</span>}
        </p>
      </>
    ), { description: c.var.lx.forumDescription(forum) || undefined, canonical: forumPath(forum) + (page > 1 ? `?page=${page}` : ""), noindex: forum.access !== "public" });
  });

  // ------------------------------------------------------------------ topic
  app.get("/topic/:id/:slug?", (c) => {
    const t = c.var.t;
    const user = c.var.user;
    const topic = getTopic(ctx, user, Number(c.req.param("id")));
    const page = clampInt(c.req.query("page"), 1, 100000, 1);
    if (c.req.param("slug") !== topic.slug) return c.redirect(topicPath(topic, page), 301);
    const forum = getForum(ctx, user, topic.forum_id);
    const { total, posts } = listPosts(ctx, user, topic.id, page, perPosts());
    const pages = Math.max(1, Math.ceil(total / perPosts()));
    if (page > pages) return c.redirect(topicPath(topic, pages), 301);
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
    const mod = canModerate(ctx, user, forum.id);
    const boardMod = isMod(user);
    const movable = mod ? moderatedForumIds(ctx, user) : new Set<number>();
    const forums = mod ? listForums(ctx, user).filter((f) => boardMod || movable.has(f.id)) : [];
    const subscribed = user ? isSubscribed(ctx, user.id, topic.id) : false;
    const replyable = canReply(ctx, topic, forum, user);
    const poll = getPoll(ctx, topic.id, user);
    const signatures = ctx.settings.bool("signatures.enabled");
    return c.var.render(topic.subject + (page > 1 ? ` (${page})` : ""), (
      <article class="thread">
        <header class="thread-head">
          <a href={forumPath(forum)} class="eyebrow-cat"><span class="cat-square" style={`--h:${hueOf(forum.name)}`}></span>{c.var.lx.forumName(forum)}</a>
          <h1>{topic.subject}</h1>
          <div class="thread-meta">
            <Avatar name={topic.author_name} size={22} file={posts.find((p) => p.id === topic.first_post_id)?.author_avatar} />
            <span><strong>{topic.author_name}</strong></span>
            <span class="dot">·</span>
            <Time c={c} ts={topic.created_at} />
            {topic.solved_post_id ? <span class="badge badge-ok"><Icon name="checkCircle" size={13} />{t("forum.solved")}</span> : null}
            {topic.sticky ? <span class="badge"><Icon name="pin" size={13} />{t(topic.sticky === 2 ? "forum.announcement" : "forum.sticky")}</span> : null}
            {topic.closed ? <span class="badge"><Icon name="lock" size={13} />{t("forum.closed")}</span> : null}
          </div>
          <div class="thread-bar">
            <div class="thread-stats">
              <span><strong>{compactNumber(c.var.locale, topic.num_replies)}</strong> {t("unit.replies", { n: topic.num_replies })}</span>
              <span><strong>{compactNumber(c.var.locale, topic.num_views)}</strong> {t("unit.views", { n: topic.num_views })}</span>
              {participants.length > 1 && (
                <span class="stack" title={participants.map((p) => p.author_name).join(", ")}>
                  {participants.slice(0, 6).map((p) => <Avatar name={p.author_name} size={22} />)}
                </span>
              )}
            </div>
            <div class="thread-actions">
              <a href={`/topic/${topic.id}/feed.xml`} class="icon-btn" title={t("footer.feed")} aria-label={t("footer.feed")}><Icon name="rss" size={16} /></a>
              {user && (
                <form method="post" action={`/topic/${topic.id}/subscribe`}>
                  <Hidden c={c} />
                  {subscribed
                    ? <button class="btn btn-secondary btn-sm" name="on" value="0"><Icon name="bellOff" />{t("forum.unsubscribe_short")}</button>
                    : <button class="btn btn-secondary btn-sm" name="on" value="1"><Icon name="bell" />{t("forum.subscribe_short")}</button>}
                </form>
              )}
              {replyable && user && <a href="#reply" class="btn btn-primary btn-sm"><Icon name="reply" />{t("topic.reply")}</a>}
            </div>
          </div>
        </header>

        {topic.status === "deleted" && <Callout kind="bad">{t("topic.deleted_note")}</Callout>}
        {topic.status === "pending" && <Callout kind="warn">{t("topic.pending_note")}</Callout>}
        {solved && page === 1 && (
          <a class="answer-teaser" href={postPath(solved.id)}>
            <span class="answer-icon"><Icon name="checkCircle" size={18} /></span>
            <span class="answer-text">
              <span class="answer-label">{t("topic.solved_by", { name: solved.author_name })}</span>
              <span class="answer-excerpt">{excerpt(solved.body, 180)}</span>
            </span>
            <Icon name="arrowRight" size={16} />
          </a>
        )}
        {poll && page === 1 && <PollBox c={c} topicId={topic.id} poll={poll} />}
        <Pager c={c} page={page} pages={pages} href={(p) => topicPath(topic, p)} />

        <div class="posts">
          {posts.map((p, i) => {
            const n = (page - 1) * perPosts() + i + 1;
            const isSolution = p.id === topic.solved_post_id;
            return (
              <section class={`post${p.status === "pending" ? " is-pending" : ""}${isSolution ? " is-solution" : ""}`} id={`p${p.id}`}>
                <header class="post-head">
                  <Avatar name={p.author_name} size={32} href={p.user_id ? userPath({ id: p.user_id }) : null} file={p.author_avatar} />
                  <div class="post-who">
                    <div class="post-name">
                      <UserLink id={p.user_id} name={p.author_name} />
                      <Badges c={c} role={p.author_role} staff={p.author_staff} />
                      {isSolution && <span class="badge badge-ok"><Icon name="check" size={12} />{t("topic.solution")}</span>}
                    </div>
                    <div class="post-sub">
                      {p.author_title && <><span>{p.author_title}</span><span class="dot">·</span></>}
                      <a href={postPath(p.id)} class="permalink"><Time c={c} ts={p.created_at} /></a>
                      {p.via === "mcp" && <><span class="dot">·</span><span title={t("topic.via_mcp")}><Icon name="sparkles" size={12} /> MCP</span></>}
                    </div>
                  </div>
                  <a href={postPath(p.id)} class="post-num" aria-label={`#${n}`}>#{n}</a>
                </header>
                {p.status === "pending" && <p class="pending-note"><Icon name="clock" size={14} />{t("topic.pending_note")}</p>}
                <div class="prose"><Html html={p.html} /></div>
                <AttachmentList c={c} list={files.get(p.id)} />
                {p.edited_at && p.edited_by && <p class="edited">{t("topic.edited", { name: p.edited_by, date: "" })}<Time c={c} ts={p.edited_at} /></p>}
                {signatures && p.author_signature && p.author_trusted && p.author_status === "active" ? <div class="signature prose"><Html html={p.author_signature} /></div> : null}
                <footer class="post-actions">
                  {replyable && p.status === "visible" && (
                    <a href={`/topic/${topic.id}/reply?quote=${p.id}`} class="act js-quote" data-post={p.id} data-author={p.author_name}><Icon name="quote" />{t("topic.quote")}</a>
                  )}
                  {canMarkSolved(ctx, topic, user) && p.id !== topic.first_post_id && p.status === "visible" && (
                    <form method="post" action={`/topic/${topic.id}/solved`}>
                      <Hidden c={c} />
                      {isSolution
                        ? <button class="act" name="post" value=""><Icon name="x" />{t("topic.unmark_solution")}</button>
                        : <button class="act act-ok" name="post" value={String(p.id)}><Icon name="checkCircle" />{t("topic.mark_solution")}</button>}
                    </form>
                  )}
                  {canEdit(ctx, p, topic, user) && <a href={`/post/${p.id}/edit`} class="act"><Icon name="edit" />{t("topic.edit")}</a>}
                  {canDelete(ctx, p, topic, user) && (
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
              </section>
            );
          })}
        </div>
        <Pager c={c} page={page} pages={pages} href={(p) => topicPath(topic, p)} />
        {topic.closed && !mod ? <Callout kind="info">{t("topic.closed_note")}</Callout> : null}

        {replyable && page === pages && user && (
          <section class="reply" id="reply">
            <h2 class="reply-title">{t("topic.your_reply")}</h2>
            <Editor ctx={ctx} c={c} action={`/topic/${topic.id}/reply`} submit={t("editor.submit")} compact />
          </section>
        )}
        {!user && (
          <div class="join">
            <div>
              <strong>{t("topic.join_title")}</strong>
              <p>{t("topic.join_text")}</p>
            </div>
            <div class="actions">
              <a class="btn btn-secondary" href={`/login?next=${encodeURIComponent(topicPath(topic, page) + "#reply")}`}>{t("nav.login")}</a>
              <a class="btn btn-primary" href="/register">{t("nav.register")}</a>
            </div>
          </div>
        )}

        {mod && (
          <details class="mod-panel">
            <summary><Icon name="shield" size={15} />{t("topic.moderate")}</summary>
            <form method="post" action={`/topic/${topic.id}/moderate`} class="mod-panel-body">
              <Hidden c={c} />
              <button class="btn btn-secondary btn-sm" name="closed" value={topic.closed ? "0" : "1"}><Icon name="lock" />{topic.closed ? t("topic.open") : t("topic.close")}</button>
              {(topic.sticky !== 2 || boardMod) && <button class="btn btn-secondary btn-sm" name="sticky" value={topic.sticky ? "0" : "1"}><Icon name="pin" />{topic.sticky ? t("topic.unstick") : t("topic.stick")}</button>}
              {boardMod && topic.sticky !== 2 && <button class="btn btn-secondary btn-sm" name="sticky" value="2"><Icon name="pin" />{t("topic.announce")}</button>}
              <select class="input-sm" name="forum_id" aria-label={t("topic.move")}>
                {forums.map((f) => <option value={String(f.id)} selected={f.id === topic.forum_id}>{"\u00a0\u00a0".repeat(f.depth) + c.var.lx.forumName(f)}</option>)}
              </select>
              <button class="btn btn-secondary btn-sm" name="move" value="1">{t("topic.move_button")}</button>
              {topic.status === "deleted" && topic.first_post_id && (
                <button class="btn btn-secondary btn-sm" formaction={`/moderation/post/${topic.first_post_id}/restore`}>{t("post.restore")}</button>
              )}
            </form>
          </details>
        )}
      </article>
    ), { description: topicDescription(topic, page === 1 ? posts[0] : undefined), canonical: topicPath(topic, page) });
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
        {topics.length ? <TopicList c={c} topics={topics} showForum /> : <Empty icon="checkCircle">{t("list.empty")}</Empty>}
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
    const forums = listForums(ctx, c.var.user);
    const forumName = new Map(forums.map((f) => [f.id, c.var.lx.forumName(f)]));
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
              {forums.map((f) => <option value={String(f.id)} selected={f.id === forumId}>{"\u00a0\u00a0".repeat(f.depth) + c.var.lx.forumName(f)}</option>)}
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
          <Avatar name={u.username} size={72} file={u.avatar} />
          <div class="profile-text">
            <h1>{u.username} <Badges c={c} role={u.role} staff={u.is_staff} /></h1>
            <p class="muted">
              {u.title && <>{u.title} · </>}
              {t("profile.member_since", { date: "" })}<Time c={c} ts={u.created_at} relative={false} />
              {u.status === "banned" && <> · <span class="chip chip-bad">{t("admin.status.banned")}</span></>}
            </p>
            <div class="profile-stats">
              <span><strong>{compactNumber(c.var.locale, u.num_posts)}</strong> {t("unit.posts", { n: u.num_posts })}</span>
              {u.last_post_at && <span>{t("profile.last_post", { date: "" })}<Time c={c} ts={u.last_post_at} /></span>}
            </div>
          </div>
          <div class="profile-actions">
            {own && <a class="btn btn-secondary" href="/settings"><Icon name="settings" />{t("profile.settings")}</a>}
            {!own && c.var.user && u.status === "active" && messagesEnabled(ctx) && <a class="btn btn-secondary" href={`/messages/new?to=${encodeURIComponent(u.username)}`}><Icon name="mail" />{t("messages.send")}</a>}
            {isMod(c.var.user) && !own && <a class="btn btn-secondary" href={`/admin/users/${u.id}`}><Icon name="shield" />{t("topic.moderate")}</a>}
          </div>
        </section>
        {ctx.settings.bool("signatures.enabled") && u.signature_html && u.trusted && u.status === "active" ? (
          <section class="section"><div class="signature prose"><Html html={u.signature_html} /></div></section>
        ) : null}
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

/** The readable subforums of a forum, from the tree listCategories built. */
function findChildren(cats: { forums: ForumListRow[] }[], id: number): ForumListRow[] {
  const walk = (list: ForumListRow[]): ForumListRow[] | null => {
    for (const f of list) {
      if (f.id === id) return f.children;
      const r = walk(f.children);
      if (r) return r;
    }
    return null;
  };
  for (const cat of cats) {
    const r = walk(cat.forums);
    if (r) return r;
  }
  return [];
}

/** Forum rows of the index and of a forum's subforum list. */
function ForumRows({ c, forums }: { c: C; forums: ForumListRow[] }) {
  const t = c.var.t;
  return (
    <ul class="cat-list">
      {forums.map((f) => (
        <li class="cat-row">
          <span class="cat-square lg" style={`--h:${hueOf(f.name)}`} aria-hidden="true"></span>
          <div class="cat-main">
            <a href={forumPath(f)} class="cat-name stretched">{c.var.lx.forumName(f)}</a>
            {f.access !== "public" && <span class="chip access-chip" title={t(`forum.access.${f.access}`)}><Icon name="lock" size={12} /></span>}
            {f.description && <p class="cat-desc">{c.var.lx.forumDescription(f)}</p>}
            {f.children.length > 0 && (
              <p class="subforums"><span class="muted">{t("forum.subforums")}:</span> {f.children.map((k, i) => <>{i > 0 && ", "}<a href={forumPath(k)}>{c.var.lx.forumName(k)}</a></>)}</p>
            )}
            {f.last_post_id && f.last_topic_id && (
              <p class="cat-latest"><span class="muted">{t("index.latest")}</span> {f.last_topic_subject} <span class="muted">· <Time c={c} ts={f.last_post_at} /></span></p>
            )}
          </div>
          <div class="cat-count"><strong>{compactNumber(c.var.locale, f.num_topics)}</strong><span>{t("unit.topics", { n: f.num_topics })}</span></div>
          <Icon name="chevronRight" class="cat-arrow" />
        </li>
      ))}
    </ul>
  );
}

/** A topic's poll: the voting form, or the results once voted, closed or for guests. */
export function PollBox({ c, topicId, poll }: { c: C; topicId: number; poll: Poll }) {
  const t = c.var.t;
  const user = c.var.user;
  const voting = canVote(poll, user) && (poll.mine.length === 0 || c.req.query("vote") === "1");
  const pct = (n: number) => (poll.total ? Math.round((n / poll.total) * 100) : 0);
  return (
    <section class="poll" id="poll">
      <h2 class="poll-q">{poll.question}</h2>
      <p class="poll-meta">
        {poll.max_choices > 1 ? t("poll.pick_up_to", { n: poll.max_choices }) : t("poll.pick_one")}
        {" · "}{t("poll.votes", { n: poll.total })}
        {poll.ends_at ? <> · {poll.closed ? t("poll.ended") : t("poll.ends")} <Time c={c} ts={poll.ends_at} /></> : null}
        {poll.closed && !poll.ends_at ? <> · {t("poll.closed")}</> : null}
      </p>
      {voting ? (
        <form method="post" action={`/topic/${topicId}/vote`}>
          <Hidden c={c} />
          <ul class="poll-options">
            {poll.options.map((o) => (
              <li class="poll-option">
                <label>
                  <input type={poll.max_choices > 1 ? "checkbox" : "radio"} name="option" value={String(o.id)} checked={poll.mine.includes(o.id)} />
                  <span>{o.text}</span>
                </label>
              </li>
            ))}
          </ul>
          <div class="actions"><button class="btn btn-primary btn-sm">{t("poll.vote")}</button></div>
        </form>
      ) : (
        <>
          <ul class="poll-options">
            {poll.options.map((o) => (
              <li class={`poll-option${poll.mine.includes(o.id) ? " mine" : ""}`}>
                <div class="poll-row"><span>{poll.mine.includes(o.id) ? "✓ " : ""}{o.text}</span><span class="n">{o.votes} · {pct(o.votes)} %</span></div>
                <div class="poll-bar"><span style={`width:${pct(o.votes)}%`}></span></div>
              </li>
            ))}
          </ul>
          {canVote(poll, user) && <div class="actions"><a class="btn btn-ghost btn-sm" href={`?vote=1#poll`}>{t("poll.change")}</a></div>}
          {!user && !poll.closed && <p class="poll-meta">{t("poll.login")}</p>}
        </>
      )}
    </section>
  );
}

export function TopicList({ c, topics, showForum }: { c: C; topics: TopicRow[]; showForum?: boolean; header?: boolean }) {
  const t = c.var.t;
  return (
    <ul class="topics">
      {topics.map((tp) => (
        <li class={`topic${tp.unread ? " unread" : ""}${tp.sticky ? " sticky" : ""}`}>
          <div class="topic-main">
            <div class="topic-title-row">
              {tp.sticky ? <Icon name="pin" size={14} class="topic-pin" /> : null}
              {tp.sticky === 2 ? <span class="badge">{t("forum.announcement")}</span> : null}
              <a class="topic-title" href={topicPath(tp)}>{tp.subject}</a>
              {tp.solved_post_id ? <span class="badge badge-ok" title={t("forum.solved")}><Icon name="check" size={12} />{t("forum.solved")}</span> : null}
              {tp.closed ? <span class="badge" title={t("forum.closed")}><Icon name="lock" size={12} /></span> : null}
              {tp.status === "pending" ? <span class="badge badge-warn">{t("forum.pending")}</span> : null}
            </div>
            {tp.first_body && <p class="topic-excerpt">{excerpt(tp.first_body, 170)}</p>}
            <div class="topic-meta">
              {showForum && tp.forum_name && <span class="meta-cat"><span class="cat-square" style={`--h:${hueOf(tp.forum_name)}`}></span>{c.var.lx.forumName(tp.forum_id, tp.forum_name)}</span>}
              <span class="meta-author"><Avatar name={tp.author_name} size={18} />{tp.author_name}</span>
              <span class="dot">·</span>
              <Time c={c} ts={tp.created_at} />
            </div>
          </div>
          <div class="topic-side">
            <span class={`replies${tp.num_replies === 0 ? " none" : ""}`} title={t("forum.replies_n", { n: tp.num_replies })}>
              <Icon name="message" size={15} />{compactNumber(c.var.locale, tp.num_replies)}
            </span>
            <a class="last" href={tp.last_post_id ? postPath(tp.last_post_id) : topicPath(tp)} title={tp.last_poster ?? ""}>
              <Time c={c} ts={tp.last_post_at} />
            </a>
          </div>
        </li>
      ))}
    </ul>
  );
}

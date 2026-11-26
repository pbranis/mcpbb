/**
 * Feeds, sitemap, robots, static files, attachments and redirects from
 * PunBB / FluxBB URLs (so links all over the internet keep working).
 */
import { Hono } from "hono";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import { Readable } from "node:stream";
import { getAttachment } from "../../forum/attachments.js";
import { getForum, getTopic, locatePost } from "../../forum/content.js";
import { ForumError, isMod, type Ctx } from "../../forum/types.js";
import { forumPath, postPath, topicPath, userPath } from "../../forum/urls.js";
import { escapeXml } from "../../lib/text.js";
import type { AppEnv, C } from "../env.js";

const TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".woff": "font/woff", ".txt": "text/plain; charset=utf-8", ".json": "application/json",
};

function sendFile(c: C, root: string, rel: string, maxAge = 86400) {
  const p = normalize(join(root, rel));
  if (!p.startsWith(normalize(root + sep)) || !existsSync(p) || !statSync(p).isFile()) return c.notFound();
  const st = statSync(p);
  const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  if (c.req.header("if-none-match") === etag) return c.body(null, 304);
  return c.body(Readable.toWeb(createReadStream(p)) as ReadableStream, 200, {
    "content-type": TYPES[extname(p).toLowerCase()] ?? "application/octet-stream",
    "cache-control": `public, max-age=${maxAge}`,
    etag,
  });
}

export function miscRoutes(ctx: Ctx, publicDir: string) {
  const app = new Hono<AppEnv>();
  const base = ctx.config.publicUrl;

  app.get("/static/*", (c) => sendFile(c, publicDir, c.req.path.slice("/static/".length), 7 * 86400));
  app.get("/theme/*", (c) => (ctx.config.themeDir ? sendFile(c, ctx.config.themeDir, c.req.path.slice("/theme/".length), 86400) : c.notFound()));
  app.get("/favicon.ico", (c) =>
    ctx.config.themeDir && existsSync(join(ctx.config.themeDir, "favicon.ico")) ? sendFile(c, ctx.config.themeDir, "favicon.ico") : sendFile(c, publicDir, "favicon.svg"),
  );

  // ------------------------------------------------------------------ attachments
  app.get("/attachments/:id/:name?", (c) => {
    const a = getAttachment(ctx, Number(c.req.param("id")));
    if (!a) throw new ForumError("not_found", "not_found");
    if (a.post_id) {
      const p = ctx.db.get<{ topic_id: number; status: string; user_id: number | null }>("SELECT topic_id, status, user_id FROM posts WHERE id = ?", a.post_id);
      const viewer = c.var.user;
      const visible = p && (p.status === "visible" || isMod(viewer) || (p.status === "pending" && viewer && p.user_id === viewer.id));
      if (!visible) throw new ForumError("not_found", "not_found");
      getTopic(ctx, viewer, p!.topic_id);
    } else if (!c.var.user || (c.var.user.id !== a.user_id && !isMod(c.var.user))) {
      throw new ForumError("not_found", "not_found");
    }
    const path = join(ctx.config.uploadsDir, a.stored_name);
    if (!existsSync(path)) throw new ForumError("not_found", "not_found");
    if (!a.is_image) ctx.db.run("UPDATE attachments SET downloads = downloads + 1 WHERE id = ?", a.id);
    const disposition = `${a.is_image || a.mime === "application/pdf" ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(a.filename)}`;
    return c.body(Readable.toWeb(createReadStream(path)) as ReadableStream, 200, {
      "content-type": a.mime === "text/plain" ? "text/plain; charset=utf-8" : a.mime,
      "content-length": String(a.size),
      "content-disposition": disposition,
      "cache-control": "private, max-age=86400",
      "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    });
  });

  // ------------------------------------------------------------------ feeds (Atom)
  const feed = (c: C, title: string, selfPath: string, htmlPath: string, where: string, params: any[]) => {
    const rows = ctx.db.all<{ id: number; author_name: string; html: string; created_at: number; edited_at: number | null; subject: string; is_first: number }>(
      `SELECT p.id, p.author_name, p.html, p.created_at, p.edited_at, t.subject, (t.first_post_id = p.id) AS is_first
         FROM posts p JOIN topics t ON t.id = p.topic_id
        WHERE p.status = 'visible' AND t.status = 'visible' AND ${where}
        ORDER BY p.id DESC LIMIT 30`,
      ...params,
    );
    const updated = new Date((rows[0]?.created_at ?? Math.floor(Date.now() / 1000)) * 1000).toISOString();
    const entries = rows.map((r) => `  <entry>
    <id>${base}${postPath(r.id)}</id>
    <title>${escapeXml((r.is_first ? "" : "Re: ") + r.subject)}</title>
    <link href="${base}${postPath(r.id)}"/>
    <author><name>${escapeXml(r.author_name)}</name></author>
    <published>${new Date(r.created_at * 1000).toISOString()}</published>
    <updated>${new Date((r.edited_at ?? r.created_at) * 1000).toISOString()}</updated>
    <content type="html">${escapeXml(r.html)}</content>
  </entry>`).join("\n");
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${base}${selfPath}</id>
  <title>${escapeXml(title)}</title>
  <link rel="self" href="${base}${selfPath}"/>
  <link href="${base}${htmlPath}"/>
  <updated>${updated}</updated>
${entries}
</feed>`;
    return c.body(xml, 200, { "content-type": "application/atom+xml; charset=utf-8", "cache-control": "public, max-age=300" });
  };

  app.get("/feed.xml", (c) => feed(c, ctx.settings.get("board.title"), "/feed.xml", "/", "1", []));
  app.get("/forum/:id/feed.xml", (c) => {
    const f = getForum(ctx, Number(c.req.param("id")));
    return feed(c, `${f.name} · ${ctx.settings.get("board.title")}`, `/forum/${f.id}/feed.xml`, forumPath(f), "t.forum_id = ?", [f.id]);
  });
  app.get("/topic/:id/feed.xml", (c) => {
    const t = getTopic(ctx, null, Number(c.req.param("id")));
    return feed(c, t.subject, `/topic/${t.id}/feed.xml`, topicPath(t), "t.id = ?", [t.id]);
  });

  app.get("/opensearch.xml", (c) =>
    c.body(`<?xml version="1.0" encoding="utf-8"?>
<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">
  <ShortName>${escapeXml(ctx.settings.get("board.title").slice(0, 16))}</ShortName>
  <Description>${escapeXml(ctx.settings.get("board.description"))}</Description>
  <Url type="text/html" template="${base}/search?q={searchTerms}"/>
</OpenSearchDescription>`, 200, { "content-type": "application/opensearchdescription+xml" }));

  // ------------------------------------------------------------------ robots, sitemap
  app.get("/robots.txt", (c) => {
    if (ctx.config.noindex) return c.text("User-agent: *\nDisallow: /\n");
    return c.text(
      ["User-agent: *", "Disallow: /search", "Disallow: /login", "Disallow: /register", "Disallow: /reset", "Disallow: /admin", "Disallow: /moderation",
        "Disallow: /settings", "Disallow: /oauth/", "Disallow: /mcp", "Disallow: /*/reply", "Disallow: /*/edit", "Disallow: /*/report", "Disallow: /*/new",
        "", `Sitemap: ${base}/sitemap.xml`, ""].join("\n"),
    );
  });

  app.get("/sitemap.xml", (c) => {
    const forums = ctx.db.all<{ id: number; slug: string; last_post_at: number | null }>("SELECT id, slug, last_post_at FROM forums");
    const topics = ctx.db.all<{ id: number; slug: string; last_post_at: number | null; num_replies: number }>(
      "SELECT id, slug, last_post_at, num_replies FROM topics WHERE status = 'visible' ORDER BY last_post_at DESC LIMIT 45000",
    );
    const per = ctx.settings.int("posts.per_page");
    const url = (loc: string, ts: number | null) => `<url><loc>${escapeXml(base + loc)}</loc>${ts ? `<lastmod>${new Date(ts * 1000).toISOString().slice(0, 10)}</lastmod>` : ""}</url>`;
    const urls = [url("/", null), ...forums.map((f) => url(forumPath(f), f.last_post_at))];
    for (const t of topics) {
      const pages = Math.max(1, Math.ceil((t.num_replies + 1) / per));
      for (let p = 1; p <= pages; p++) urls.push(url(topicPath(t, p), p === pages ? t.last_post_at : null));
    }
    return c.body(`<?xml version="1.0" encoding="utf-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>`, 200, {
      "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=3600",
    });
  });

  // ------------------------------------------------------------------ PunBB / FluxBB URLs
  const q = (c: C, k: string) => c.req.query(k) ?? "";
  const num = (s: string) => (/^\d+$/.test(s) ? Number(s) : 0);
  const pageOf = (c: C) => Math.max(1, num(q(c, "p")) || 1);
  const topicUrl = (id: number, page = 1) => {
    try {
      return topicPath(getTopic(ctx, null, id), page);
    } catch {
      return null;
    }
  };
  const postUrl = (id: number) => {
    try {
      const { topic, page } = locatePost(ctx, null, id, ctx.settings.int("posts.per_page"));
      return `${topicPath(topic, page)}#p${id}`;
    } catch {
      return null;
    }
  };
  const forumUrl = (id: number, page = 1) => {
    try {
      return forumPath(getForum(ctx, id)) + (page > 1 ? `?page=${page}` : "");
    } catch {
      return null;
    }
  };
  const go = (c: C, url: string | null) => (url ? c.redirect(url, 301) : c.notFound());

  app.get("/index.php", (c) => c.redirect("/", 301));
  app.get("/viewforum.php", (c) => go(c, forumUrl(num(q(c, "id")), pageOf(c))));
  app.get("/viewtopic.php", (c) => {
    const pid = num(q(c, "pid"));
    if (pid) return go(c, postUrl(pid));
    const id = num(q(c, "id"));
    const action = q(c, "action");
    if (action === "new" || action === "last") {
      const last = ctx.db.value<number>("SELECT last_post_id FROM topics WHERE id = ? AND status = 'visible'", id);
      if (last) return go(c, postUrl(last));
    }
    return go(c, topicUrl(id, pageOf(c)));
  });
  app.get("/profile.php", (c) => (num(q(c, "id")) ? c.redirect(userPath({ id: num(q(c, "id")) }), 301) : c.redirect("/settings", 301)));
  app.get("/userlist.php", (c) => c.redirect("/", 301));
  app.get("/search.php", (c) => {
    const action = q(c, "action");
    if (action === "show_recent" || action === "show_24h" || action === "show_new") return c.redirect("/recent", 301);
    if (action === "show_unanswered") return c.redirect("/unanswered", 301);
    const kw = q(c, "keywords");
    return c.redirect(kw ? `/search?q=${encodeURIComponent(kw)}` : "/search", 301);
  });
  app.get("/login.php", (c) => c.redirect(q(c, "action") === "forget" ? "/reset" : "/login", 301));
  app.get("/register.php", (c) => c.redirect("/register", 301));
  app.get("/post.php", (c) => {
    if (num(q(c, "tid"))) return c.redirect(`/topic/${num(q(c, "tid"))}/reply${num(q(c, "qid")) ? `?quote=${num(q(c, "qid"))}` : ""}`, 301);
    if (num(q(c, "fid"))) return c.redirect(`/forum/${num(q(c, "fid"))}/new`, 301);
    return c.redirect("/", 301);
  });
  app.get("/extern.php", (c) => {
    if (num(q(c, "tid"))) return c.redirect(`/topic/${num(q(c, "tid"))}/feed.xml`, 301);
    if (num(q(c, "fid"))) return c.redirect(`/forum/${num(q(c, "fid"))}/feed.xml`, 301);
    return c.redirect("/feed.xml", 301);
  });
  for (const p of ["/help.php", "/misc.php", "/rules.php", "/edit.php", "/delete.php", "/moderate.php"]) {
    app.get(p, (c) => {
      const id = num(q(c, "id"));
      if (p === "/edit.php" && id) return c.redirect(`/post/${id}/edit`, 301);
      if (p === "/moderate.php") return c.redirect("/moderation", 301);
      return c.redirect("/", 301);
    });
  }
  // PunBB "file based" SEF URLs: topic123.html, topic123-some-title.html, forum1-general.html, post456.html, user7.html
  app.get("/:sef{(forum|topic|post|user)[0-9]+(-[^/]*)?\\.html}", (c) => {
    const m = c.req.param("sef").match(/^(forum|topic|post|user)(\d+)/)!;
    const id = Number(m[2]);
    switch (m[1]) {
      case "forum": return go(c, forumUrl(id));
      case "topic": return go(c, topicUrl(id));
      case "post": return go(c, postUrl(id));
      default: return c.redirect(userPath({ id }), 301);
    }
  });

  return app;
}

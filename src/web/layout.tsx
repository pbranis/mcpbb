/** @jsxImportSource hono/jsx */
import type { Child } from "hono/jsx";
import { raw } from "hono/html";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { formatDate, relativeTime } from "../lib/i18n.js";
import { renderMarkdown } from "../lib/markdown.js";
import { isAdmin, isMod, type Ctx, type User } from "../forum/types.js";
import { userPath } from "../forum/urls.js";
import type { C } from "./env.js";

// ---------------------------------------------------------------------------
// Theme files (optional, from MCPBB_THEME_DIR): theme.css, head.html,
// header.html, footer.html. Read once and re-read when they change.
// ---------------------------------------------------------------------------
const themeCache = new Map<string, { mtime: number; text: string }>();
export function themeFile(ctx: Ctx, name: string): string | null {
  if (!ctx.config.themeDir) return null;
  const p = join(ctx.config.themeDir, name);
  if (!existsSync(p)) return null;
  const mtime = statSync(p).mtimeMs;
  const hit = themeCache.get(p);
  if (hit && hit.mtime === mtime) return hit.text;
  const text = readFileSync(p, "utf8");
  themeCache.set(p, { mtime, text });
  return text;
}

const ASSET_VERSION = Date.now().toString(36);

export function Layout(props: { ctx: Ctx; c: C; title: string; children: Child; noindex?: boolean }) {
  const { ctx, c } = props;
  const t = c.var.t;
  const user = c.var.user;
  const board = ctx.settings.get("board.title");
  const announcement = ctx.settings.get("board.announcement").trim();
  const footerNote = ctx.settings.get("board.footer_note").trim();
  const pageTitle = props.title && props.title !== board ? `${props.title} · ${board}` : board;
  const themeCss = ctx.config.themeDir && existsSync(join(ctx.config.themeDir, "theme.css"));
  const head = themeFile(ctx, "head.html");
  const header = themeFile(ctx, "header.html");
  const footer = themeFile(ctx, "footer.html");
  const modCount = isMod(user)
    ? (ctx.db.value<number>("SELECT COUNT(*) FROM posts WHERE status = 'pending'") ?? 0) +
      (ctx.db.value<number>("SELECT COUNT(*) FROM reports WHERE resolved_at IS NULL") ?? 0)
    : 0;
  const path = new URL(c.req.url).pathname;
  return (
    <html lang={c.var.locale}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{pageTitle}</title>
        <meta name="description" content={ctx.settings.get("board.description")} />
        {(props.noindex || ctx.config.noindex) && <meta name="robots" content="noindex, nofollow" />}
        <link rel="stylesheet" href={`/static/style.css?v=${ASSET_VERSION}`} />
        {themeCss && <link rel="stylesheet" href={`/theme/theme.css?v=${ASSET_VERSION}`} />}
        <link rel="alternate" type="application/atom+xml" title={board} href="/feed.xml" />
        <link rel="search" type="application/opensearchdescription+xml" title={board} href="/opensearch.xml" />
        <meta name="csrf-token" content={c.var.csrf} />
        {head && raw(head)}
        <script src={`/static/app.js?v=${ASSET_VERSION}`} defer></script>
      </head>
      <body>
        <a class="skip" href="#main">{t("skip")}</a>
        {header && raw(header)}
        <header class="bar">
          <div class="wrap bar-inner">
            <a class="brand" href="/">{board}</a>
            <form class="bar-search" action="/search" method="get" role="search">
              <input type="search" name="q" placeholder={t("search.placeholder")} aria-label={t("search.placeholder")} />
            </form>
            <button class="menu-toggle" type="button" aria-expanded="false" aria-controls="nav">{t("nav.menu")}</button>
            <nav id="nav" class="nav">
              <a href="/recent" class={path === "/recent" ? "on" : ""}>{t("nav.recent")}</a>
              <a href="/unanswered" class={path === "/unanswered" ? "on" : ""}>{t("nav.unanswered")}</a>
              {isMod(user) && (
                <a href="/moderation" class={path.startsWith("/moderation") ? "on" : ""}>
                  {t("nav.moderation")}{modCount > 0 && <span class="count">{modCount}</span>}
                </a>
              )}
              {isAdmin(user) && <a href="/admin" class={path.startsWith("/admin") ? "on" : ""}>{t("nav.admin")}</a>}
              {user ? (
                <>
                  <a href={userPath(user)} class="me">{user.username}</a>
                  <form method="post" action="/logout" class="inline">
                    <input type="hidden" name="_csrf" value={c.var.csrf} />
                    <button type="submit" class="link">{t("nav.logout")}</button>
                  </form>
                </>
              ) : (
                <>
                  <a href={`/login?next=${encodeURIComponent(path === "/login" || path === "/register" ? "/" : path + new URL(c.req.url).search)}`}>{t("nav.login")}</a>
                  <a href="/register" class="button small">{t("nav.register")}</a>
                </>
              )}
            </nav>
          </div>
        </header>
        {announcement && (
          <div class="announcement">
            <div class="wrap">{raw(renderMarkdown(announcement))}</div>
          </div>
        )}
        <main id="main" class="wrap">
          <Notice c={c} />
          {props.children}
        </main>
        {footer ? (
          raw(footer)
        ) : null}
        <footer class="foot">
          <div class="wrap">
            {footerNote && <div class="foot-note">{raw(renderMarkdown(footerNote))}</div>}
            <p>
              <a href="/feed.xml">{t("footer.feed")}</a> ·{" "}
              {raw(t("footer.powered", { link: '<a href="https://github.com/pbranis/mcpbb">mcpBB</a>' }))}
            </p>
          </div>
        </footer>
      </body>
    </html>
  );
}

/** ?notice=<key> and ?error=<key> after redirects (only known message keys are shown). */
function Notice({ c }: { c: C }) {
  const u = new URL(c.req.url);
  const notice = u.searchParams.get("notice");
  const error = u.searchParams.get("error");
  const t = c.var.t;
  // numbers from the query (e.g. ?notice=spam.applied&users=3&posts=5) fill the message placeholders
  const params: Record<string, string | number> = {};
  for (const [k, v] of u.searchParams) if (/^\d{1,9}$/.test(v)) params[k] = Number(v);
  const show = (k: string | null) => (k && /^[a-z_.]+$/.test(k) && t(k) !== k ? t(k, params) : null);
  const n = show(notice);
  const e = show(error ? `err.${error}` : null);
  return (
    <>
      {n && <p class="notice ok" role="status">{n}</p>}
      {e && <p class="notice bad" role="alert">{e}</p>}
    </>
  );
}

export function ErrorBox({ message }: { message: string | null | undefined }) {
  return message ? <p class="notice bad" role="alert">{message}</p> : null;
}

export function Time({ c, ts, relative = true }: { c: C; ts: number | null | undefined; relative?: boolean }) {
  if (!ts) return null;
  const iso = new Date(ts * 1000).toISOString();
  const full = formatDate(c.var.locale, ts);
  return <time datetime={iso} title={full}>{relative ? relativeTime(c.var.locale, ts) : full}</time>;
}

export function Pager({ c, page, pages, href }: { c: C; page: number; pages: number; href: (p: number) => string }) {
  if (pages <= 1) return null;
  const t = c.var.t;
  const nums: (number | "…")[] = [];
  for (let p = 1; p <= pages; p++) {
    if (p === 1 || p === pages || Math.abs(p - page) <= 2) nums.push(p);
    else if (nums[nums.length - 1] !== "…") nums.push("…");
  }
  return (
    <nav class="pager" aria-label={t("page.of", { page, pages })}>
      {page > 1 && <a href={href(page - 1)} rel="prev">← {t("page.prev")}</a>}
      {nums.map((p) => (p === "…" ? <span class="gap">…</span> : p === page ? <span class="cur" aria-current="page">{p}</span> : <a href={href(p)}>{p}</a>))}
      {page < pages && <a href={href(page + 1)} rel="next">{t("page.next")} →</a>}
    </nav>
  );
}

export function UserLink({ id, name }: { id: number | null; name: string }) {
  return id ? <a href={userPath({ id })} class="user">{name}</a> : <span class="user guest">{name}</span>;
}

export function Badges({ c, role, staff }: { c: C; role?: string | null; staff?: number | null }) {
  const t = c.var.t;
  return (
    <>
      {staff ? <span class="badge staff">{t("topic.staff")}</span> : null}
      {role === "admin" || role === "moderator" ? <span class="badge mod">{t(`profile.role.${role}`)}</span> : null}
    </>
  );
}

export function Hidden({ c }: { c: C }) {
  return <input type="hidden" name="_csrf" value={c.var.csrf} />;
}

export const userIsMod = (u: User | null) => isMod(u);

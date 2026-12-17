import type { Child } from "hono/jsx";
import { raw } from "hono/html";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { formatDate, LANG_NAMES, relativeTime, SUPPORTED_LOCALES } from "../lib/i18n.js";

import { renderMarkdown } from "../lib/markdown.js";
import { isAdmin, isMod, type Ctx, type User } from "../forum/types.js";
import { moderatedForumIds, readableForumSql } from "../forum/access.js";
import { messagesEnabled, unreadMessages } from "../forum/messages.js";
import { userPath } from "../forum/urls.js";
import type { C } from "./env.js";
import { Avatar, hueOf, Icon } from "./icons.js";

// ---------------------------------------------------------------------------
// Theme files (optional, from MCPBB_THEME_DIR):
//   theme.css    loaded after the default stylesheet
//   brand.html   replaces the brand (logo + name) in the header
//   nav.html     extra links at the end of the main navigation
//   head.html    extra tags in <head>
//   header.html  above the header, footer.html  inside the footer
// brand, nav, header and footer may have a variant per interface language,
// e.g. nav.cs.html, used instead of nav.html for Czech pages.
// Read once and re-read when they change.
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

/** A theme partial in the page language (name.<locale>.html), else name.html. */
function themePart(ctx: Ctx, name: string, locale: string): string | null {
  return themeFile(ctx, `${name}.${locale}.html`) ?? themeFile(ctx, `${name}.html`);
}

const ASSET_VERSION = Date.now().toString(36);

/**
 * `description` overrides the board description in <meta name="description">
 * (topics use the start of their first post). `canonical` is the canonical path
 * of an indexable page: the same content is served under ?lang=…, tracking
 * parameters and old slugs, and search engines should keep one address.
 */
export function Layout(props: { ctx: Ctx; c: C; title: string; children: Child; noindex?: boolean; layout?: "app" | "plain"; description?: string; canonical?: string }) {
  const { ctx, c } = props;
  const t = c.var.t;
  const user = c.var.user;
  const board = c.var.lx.board("board.title");
  const announcement = c.var.lx.board("board.announcement").trim();
  const footerNote = c.var.lx.board("board.footer_note").trim();
  const pageTitle = props.title && props.title !== board ? `${props.title} · ${board}` : board;
  const themeCss = ctx.config.themeDir && existsSync(join(ctx.config.themeDir, "theme.css"));
  const brand = themePart(ctx, "brand", c.var.locale);
  const extraNav = themePart(ctx, "nav", c.var.locale);
  const head = themeFile(ctx, "head.html");
  const header = themePart(ctx, "header", c.var.locale);
  const footer = themePart(ctx, "footer", c.var.locale);
  // board moderators count everything; moderators of single forums their forums
  const modForums = user && !isMod(user) ? [...moderatedForumIds(ctx, user)] : [];
  const moderates = isMod(user) || modForums.length > 0;
  const inMine = modForums.length ? ` AND topic_id IN (SELECT id FROM topics WHERE forum_id IN (${modForums.join(",")}))` : "";
  const modCount = moderates
    ? (ctx.db.value<number>(`SELECT COUNT(*) FROM posts WHERE status = 'pending' AND spam_reasons IS NULL${inMine}`) ?? 0) +
      (ctx.db.value<number>(`SELECT COUNT(*) FROM reports WHERE resolved_at IS NULL${inMine ? ` AND post_id IN (SELECT id FROM posts WHERE 1${inMine})` : ""}`) ?? 0)
    : 0;
  const pms = user && messagesEnabled(ctx);
  const unreadPms = pms ? unreadMessages(ctx, user) : 0;
  const url = new URL(c.req.url);
  const path = url.pathname;
  const here = path === "/login" || path === "/register" ? "/" : path + url.search;
  const app = props.layout !== "plain";
  // top-level forums the viewer may read (subforums are listed on their parent's page)
  const forums = app ? ctx.db.all<{ id: number; name: string; slug: string }>(
    `SELECT id, name, slug FROM forums f WHERE parent_id IS NULL AND ${readableForumSql(ctx, user, "f.id")} ORDER BY position, id`,
  ) : [];
  const currentForum = (() => {
    const m = path.match(/^\/forum\/(\d+)/);
    if (m) return Number(m[1]);
    const tm = path.match(/^\/topic\/(\d+)/);
    return tm ? ctx.db.value<number>("SELECT forum_id FROM topics WHERE id = ?", Number(tm[1])) ?? 0 : 0;
  })();
  const on = (p: string) => (p === "/" ? path === "/" : path.startsWith(p)) ? "on" : undefined;

  return (
    <html lang={c.var.locale}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{pageTitle}</title>
        <meta name="description" content={props.description || c.var.lx.board("board.description")} />
        {props.canonical && !(props.noindex || ctx.config.noindex) && <link rel="canonical" href={ctx.config.publicUrl + props.canonical} />}
        <meta name="color-scheme" content="light dark" />
        {(props.noindex || ctx.config.noindex) && <meta name="robots" content="noindex, nofollow" />}
        <link rel="icon" href="/favicon.ico" />
        <link rel="stylesheet" href={`/static/style.css?v=${ASSET_VERSION}`} />
        {themeCss && <link rel="stylesheet" href={`/theme/theme.css?v=${ASSET_VERSION}`} />}
        <link rel="alternate" type="application/atom+xml" title={board} href="/feed.xml" />
        <link rel="search" type="application/opensearchdescription+xml" title={board} href="/opensearch.xml" />
        <meta name="csrf-token" content={c.var.csrf} />
        {head && raw(head)}
        <script src={`/static/app.js?v=${ASSET_VERSION}`} defer></script>
      </head>
      <body class={app ? "with-sidebar" : "plain"}>
        <a class="skip" href="#main">{t("skip")}</a>
        {header && raw(header)}
        <header class="topbar">
          <div class="topbar-inner">
            {app && (
              <button class="icon-btn nav-toggle" type="button" aria-expanded="false" aria-controls="sidebar" aria-label={t("nav.menu")}>
                <Icon name="menu" size={20} />
              </button>
            )}
            <a class="brand" href="/" aria-label={board}>
              {brand ? raw(brand) : (<><span class="brand-mark" aria-hidden="true">{board.slice(0, 1)}</span><span class="brand-name">{board}</span></>)}
            </a>
            <form class="search" action="/search" method="get" role="search">
              <Icon name="search" />
              <input type="search" name="q" placeholder={t("search.placeholder")} aria-label={t("search.placeholder")} />
              <kbd aria-hidden="true">/</kbd>
            </form>
            <div class="topbar-actions">
              <details class="lang-menu">
                <summary aria-label={`${t("profile.language")}: ${LANG_NAMES[c.var.locale] ?? c.var.locale}`} title={t("profile.language")}>
                  <Icon name="globe" size={16} /><span>{c.var.locale.toUpperCase()}</span>
                </summary>
                <nav class="menu" aria-label={t("profile.language")}>
                  {SUPPORTED_LOCALES.map((l) => (
                    <a href={`/lang/${l}?next=${encodeURIComponent(path + url.search)}`} hreflang={l} lang={l} aria-current={l === c.var.locale ? "true" : undefined}>
                      {LANG_NAMES[l] ?? l}{l === c.var.locale && <Icon name="check" class="menu-check" />}
                    </a>
                  ))}
                </nav>
              </details>
              {pms && (
                <a class="icon-btn" href="/messages" title={t("nav.messages")} aria-label={t("nav.messages")}>
                  <Icon name="mail" size={18} />
                  {unreadPms > 0 && <span class="dot-count">{unreadPms}</span>}
                </a>
              )}
              {moderates && (
                <a class="icon-btn" href="/moderation" title={t("nav.moderation")} aria-label={t("nav.moderation")}>
                  <Icon name="inbox" size={18} />
                  {modCount > 0 && <span class="dot-count">{modCount}</span>}
                </a>
              )}
              {user ? (
                <details class="user-menu">
                  <summary aria-label={user.username}><Avatar name={user.username} size={30} file={user.avatar} /></summary>
                  <div class="menu" role="menu">
                    <div class="menu-head">
                      <strong>{user.username}</strong>
                      {user.email && <span>{user.email}</span>}
                    </div>
                    <a href={userPath(user)} role="menuitem"><Icon name="user" />{t("nav.profile")}</a>
                    <a href="/settings" role="menuitem"><Icon name="settings" />{t("profile.settings")}</a>
                    {pms && <a href="/messages" role="menuitem"><Icon name="mail" />{t("nav.messages")}{unreadPms > 0 && <span class="menu-count">{unreadPms}</span>}</a>}
                    {moderates && <a href="/moderation" role="menuitem"><Icon name="inbox" />{t("nav.moderation")}{modCount > 0 && <span class="menu-count">{modCount}</span>}</a>}
                    {isAdmin(user) && <a href="/admin" role="menuitem"><Icon name="shield" />{t("nav.admin")}</a>}
                    <form method="post" action="/logout">
                      <input type="hidden" name="_csrf" value={c.var.csrf} />
                      <button type="submit" role="menuitem"><Icon name="logout" />{t("nav.logout")}</button>
                    </form>
                  </div>
                </details>
              ) : (
                <>
                  <a class="btn btn-ghost hide-sm" href={`/login?next=${encodeURIComponent(here)}`}>{t("nav.login")}</a>
                  <a class="btn btn-primary" href="/register">{t("nav.register")}</a>
                </>
              )}
            </div>
          </div>
        </header>
        {announcement && (
          <div class="announce" role="note"><div class="announce-inner">{raw(renderMarkdown(announcement))}</div></div>
        )}
        <div class={app ? "shell" : "shell shell-plain"}>
          {app && (
            <aside id="sidebar" class="sidebar">
              <nav class="side-nav" aria-label="Main">
                <a href="/" class={on("/")}><Icon name="grid" />{t("nav.home")}</a>
                <a href="/recent" class={on("/recent")}><Icon name="clock" />{t("nav.recent")}</a>
                <a href="/unanswered" class={on("/unanswered")}><Icon name="message" />{t("nav.unanswered")}</a>
                <a href="/search" class={on("/search")}><Icon name="search" />{t("nav.search")}</a>
                {pms && <a href="/messages" class={on("/messages")}><Icon name="mail" />{t("nav.messages")}{unreadPms > 0 && <span class="side-count">{unreadPms}</span>}</a>}
                {moderates && <a href="/moderation" class={on("/moderation")}><Icon name="inbox" />{t("nav.moderation")}{modCount > 0 && <span class="side-count">{modCount}</span>}</a>}
                {isAdmin(user) && <a href="/admin" class={on("/admin")}><Icon name="shield" />{t("nav.admin")}</a>}
              </nav>
              {forums.length > 0 && (
                <nav class="side-nav" aria-label={t("nav.index")}>
                  <div class="side-title">{t("nav.index")}</div>
                  {forums.map((f) => (
                    <a href={`/forum/${f.id}/${f.slug}`} class={currentForum === f.id ? "on" : undefined}>
                      <span class="cat-square" style={`--h:${hueOf(f.name)}`} aria-hidden="true"></span>{c.var.lx.forumName(f)}
                    </a>
                  ))}
                </nav>
              )}
              {extraNav && (
                <nav class="side-nav side-links" aria-label="Links">
                  {raw(extraNav)}
                </nav>
              )}
            </aside>
          )}
          <main id="main" class="content">
            <Notice c={c} />
            {props.children}
          </main>
        </div>
        <footer class="footer">
          <div class="footer-inner">
            <div class="footer-left">{footer ? raw(footer) : footerNote ? raw(renderMarkdown(footerNote)) : <span>{board}</span>}</div>
            <div class="footer-right">
              <a href="/feed.xml"><Icon name="rss" size={14} />{t("footer.feed")}</a>
              <span>{raw(t("footer.powered", { link: '<a href="https://github.com/pbranis/mcpbb">mcpBB</a>' }))}</span>
            </div>
          </div>
        </footer>
      </body>
    </html>
  );
}

/** ?notice=<key> and ?error=<key> after redirects (only known message keys are shown). */
function Notice({ c }: { c: C }) {
  const u = new URL(c.req.url);
  const t = c.var.t;
  // numbers from the query (e.g. ?notice=spam.applied&users=3&posts=5) fill the message placeholders
  const params: Record<string, string | number> = {};
  for (const [k, v] of u.searchParams) if (/^\d{1,9}$/.test(v)) params[k] = Number(v);
  const show = (k: string | null) => (k && /^[a-z_.]+$/.test(k) && t(k) !== k ? t(k, params) : null);
  const n = show(u.searchParams.get("notice"));
  const error = u.searchParams.get("error");
  const e = show(error ? `err.${error}` : null);
  return (
    <>
      {n && <Callout kind="ok">{n}</Callout>}
      {e && <Callout kind="bad">{e}</Callout>}
    </>
  );
}

export function Callout({ kind = "info", children }: { kind?: "info" | "ok" | "bad" | "warn"; children: Child }) {
  const icon = { info: "info", ok: "checkCircle", bad: "alert", warn: "alert" }[kind];
  return (
    <div class={`callout ${kind}`} role={kind === "bad" ? "alert" : "status"}>
      <Icon name={icon} size={18} />
      <div>{children}</div>
    </div>
  );
}

export function ErrorBox({ message }: { message: string | null | undefined }) {
  return message ? <Callout kind="bad">{message}</Callout> : null;
}

export function Time({ c, ts, relative = true }: { c: C; ts: number | null | undefined; relative?: boolean }) {
  if (!ts) return null;
  const iso = new Date(ts * 1000).toISOString();
  const full = formatDate(c.var.locale, ts);
  return <time datetime={iso} title={full}>{relative ? relativeTime(c.var.locale, ts) : formatDate(c.var.locale, ts, false)}</time>;
}

export function Pager({ c, page, pages, href }: { c: C; page: number; pages: number; href: (p: number) => string }) {
  if (pages <= 1) return null;
  const t = c.var.t;
  const nums: (number | "…")[] = [];
  for (let p = 1; p <= pages; p++) {
    if (p === 1 || p === pages || Math.abs(p - page) <= 1) nums.push(p);
    else if (nums[nums.length - 1] !== "…") nums.push("…");
  }
  return (
    <nav class="pager" aria-label={t("page.of", { page, pages })}>
      {page > 1 ? <a href={href(page - 1)} rel="prev" class="pager-step"><Icon name="arrowLeft" />{t("page.prev")}</a> : <span class="pager-step disabled"><Icon name="arrowLeft" />{t("page.prev")}</span>}
      <span class="pager-nums">
        {nums.map((p) => (p === "…" ? <span class="gap">…</span> : p === page ? <span class="cur" aria-current="page">{p}</span> : <a href={href(p)}>{p}</a>))}
      </span>
      {page < pages ? <a href={href(page + 1)} rel="next" class="pager-step">{t("page.next")}<Icon name="arrowRight" /></a> : <span class="pager-step disabled">{t("page.next")}<Icon name="arrowRight" /></span>}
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
      {staff ? <span class="badge badge-staff"><Icon name="shield" size={12} />{t("topic.staff")}</span> : null}
      {!staff && (role === "admin" || role === "moderator") ? <span class="badge">{t(`profile.role.${role}`)}</span> : null}
    </>
  );
}

export function Hidden({ c }: { c: C }) {
  return <input type="hidden" name="_csrf" value={c.var.csrf} />;
}

export const userIsMod = (u: User | null) => isMod(u);

export function compactNumber(locale: string, n: number): string {
  return n < 1000 ? String(n) : new Intl.NumberFormat(locale === "cs" ? "cs-CZ" : "en", { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

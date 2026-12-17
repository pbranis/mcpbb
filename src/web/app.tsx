import { Hono } from "hono";
import { fileURLToPath } from "node:url";
import type { Child } from "hono/jsx";
import { ForumError, type Ctx } from "../forum/types.js";
import { Labels } from "../forum/l10n.js";
import { pickLocale, SUPPORTED_LOCALES, translator } from "../lib/i18n.js";
import { getCookie, setCookie } from "hono/cookie";
import { safeNext } from "../lib/util.js";
import { mcpRoutes } from "../mcp/routes.js";
import type { AppEnv } from "./env.js";
import { Layout } from "./layout.js";
import { accountRoutes } from "./routes/account.js";
import { messageRoutes } from "./routes/messages.js";
import { adminRoutes } from "./routes/admin.js";
import { authRoutes } from "./routes/auth.js";
import { miscRoutes } from "./routes/misc.js";
import { moderationRoutes } from "./routes/moderation.js";
import { postingRoutes } from "./routes/posting.js";
import { publicRoutes } from "./routes/public.js";
import { checkCsrf, checkOrigin, clientIp, csrfToken, loadSession } from "./security.js";

export const PUBLIC_DIR = fileURLToPath(new URL("../../public/", import.meta.url));

/** Machine endpoints: no session cookies, no CSRF form token. */
const MACHINE = /^\/(?:mcp|oauth\/(?:token|register|revoke)|\.well-known\/.*|unsubscribe)(?:\/|$)/;
/** Sign in with Apple posts its answer from appleid.apple.com: no Origin of ours and no CSRF token.
 *  The sealed state cookie set when the sign-in began is the check (routes/auth.tsx). */
const FORM_POST_CALLBACK = /^\/auth\/apple\/callback$/;

const DEFAULT_CSP =
  "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline' https:; font-src 'self' https: data:; " +
  "script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'";

export function createApp(ctx: Ctx): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const csp = process.env.MCPBB_CSP ?? DEFAULT_CSP;
  const maxUpload = ctx.config.uploads.maxBytes * 10 + 1024 * 1024;
  const maxForm = 1024 * 1024;

  const setLangCookie = (c: Parameters<typeof setCookie>[0], code: string) =>
    setCookie(c, "mcpbb_lang", code, { path: "/", maxAge: 365 * 86400, sameSite: "Lax", secure: ctx.config.publicUrl.startsWith("https://") });

  app.use("*", async (c, next) => {
    c.set("ip", clientIp(ctx, c));

    const path = c.req.path;
    // "//host" would turn into a protocol-relative redirect to another site
    if (path.startsWith("//")) return c.text("Not found", 404);
    if (path.length > 1 && path.endsWith("/") && c.req.method === "GET") {
      const u = new URL(c.req.url);
      return c.redirect("/" + path.replace(/^\/+|\/+$/g, "") + u.search, 301);
    }

    const machine = MACHINE.test(path);
    const session = machine && !path.startsWith("/unsubscribe") ? null : loadSession(ctx, c);
    const user = session?.user ?? null;
    // ?lang=xx on a link from elsewhere (e.g. a language version of the company site): remember it and drop the parameter
    const askedLang = c.req.method === "GET" ? c.req.query("lang") : undefined;
    if (askedLang !== undefined && !machine) {
      const u = new URL(c.req.url);
      u.searchParams.delete("lang");
      if (SUPPORTED_LOCALES.includes(askedLang)) setLangCookie(c, askedLang);
      return c.redirect(u.pathname + u.search, 302);
    }
    const cookieLang = getCookie(c, "mcpbb_lang");
    const locale = user?.locale || (cookieLang && SUPPORTED_LOCALES.includes(cookieLang) ? cookieLang : null)
      || pickLocale(c.req.header("accept-language"), ctx.settings.get("board.locale"));
    c.set("user", user);
    c.set("locale", locale);
    c.set("t", translator(locale));
    c.set("lx", new Labels(ctx, locale));
    c.set("csrf", machine ? "" : csrfToken(ctx, c, session));
    c.set("render", (title: string, body: Child, opts?: { status?: number; noindex?: boolean; layout?: "app" | "plain"; description?: string; canonical?: string }) =>
      c.html(<Layout ctx={ctx} c={c} title={title} noindex={opts?.noindex} layout={opts?.layout} description={opts?.description} canonical={opts?.canonical}>{body}</Layout>, (opts?.status ?? 200) as any),
    );

    if (c.req.method === "POST" && !machine) {
      // Everything that can be decided without reading the body is decided first:
      // cross-site posts, a missing length, size limits; uploads only from logged-in members.
      const forbidden = () => c.var.render(c.var.t("err.csrf"), <p class="notice bad">{c.var.t("err.csrf")}</p>, { status: 403, noindex: true });
      const external = FORM_POST_CALLBACK.test(path);
      if (!external && !checkOrigin(ctx, c)) return forbidden();
      const type = c.req.header("content-type") ?? "";
      const lenHeader = c.req.header("content-length");
      if (lenHeader === undefined && (c.req.header("transfer-encoding") || type)) return c.text("Length required", 411);
      const multipart = type.includes("multipart");
      if (multipart && !session) return forbidden();
      if (Number(lenHeader ?? 0) > (multipart ? maxUpload : maxForm)) return c.text("Payload too large", 413);
      let token: string | undefined;
      if (type.includes("form")) {
        const body = await c.req.parseBody({ all: true });
        token = typeof body._csrf === "string" ? body._csrf : undefined;
      } else {
        token = c.req.header("x-csrf-token");
      }
      if (!external && !checkCsrf(ctx, c, session, token)) {
        return c.var.render(c.var.t("err.csrf"), <p class="notice bad">{c.var.t("err.csrf")}</p>, { status: 403, noindex: true });
      }
    }

    await next();

    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "strict-origin-when-cross-origin");
    if ((c.res.headers.get("content-type") ?? "").startsWith("text/html")) {
      if (!c.res.headers.get("content-security-policy")) c.header("content-security-policy", csp);
      c.header("x-frame-options", "DENY");
      if (user) c.header("cache-control", "private, no-store");
    }
  });

  // language switch: remembered in a cookie, and in the profile of a signed-in member
  app.get("/lang/:code", (c) => {
    const code = c.req.param("code");
    if (SUPPORTED_LOCALES.includes(code)) {
      setLangCookie(c, code);
      if (c.var.user) ctx.db.run("UPDATE users SET locale = ? WHERE id = ?", code, c.var.user.id);
    }
    return c.redirect(safeNext(c.req.query("next")));
  });

  app.route("/", miscRoutes(ctx, PUBLIC_DIR));
  app.route("/", mcpRoutes(ctx));
  app.route("/", authRoutes(ctx));
  app.route("/", accountRoutes(ctx));
  app.route("/", messageRoutes(ctx));
  app.route("/", moderationRoutes(ctx));
  app.route("/", adminRoutes(ctx));
  app.route("/", postingRoutes(ctx));
  app.route("/", publicRoutes(ctx));

  app.notFound((c) => {
    const t = c.var.t ?? translator("en");
    if (!(c.var as any).render) return c.text("Not found", 404);
    return c.var.render(t("err.not_found"), (
      <div class="narrow"><h1>{t("err.not_found")}</h1><p>{t("err.not_found_text")}</p><p><a href="/">{t("nav.index")}</a></p></div>
    ), { status: 404, noindex: true });
  });

  app.onError((err, c) => {
    const t = c.var.t ?? translator("en");
    if (err instanceof ForumError) {
      if (err.code === "unauthorized" && c.req.method === "GET" && (c.var as any).render) {
        return c.redirect(`/login?next=${encodeURIComponent(c.req.path + new URL(c.req.url).search)}`);
      }
      if (!(c.var as any).render) return c.json({ error: err.code, message: err.message }, err.status as any);
      const title = err.code === "not_found" ? t("err.not_found") : t("err.generic");
      return c.var.render(title, (
        <div class="narrow"><h1>{title}</h1><p>{t(`err.${err.message}`)}</p><p><a href="/">{t("nav.index")}</a></p></div>
      ), { status: err.status, noindex: true });
    }
    console.error(`[error] ${c.req.method} ${c.req.path}:`, err);
    if (!(c.var as any).render) return c.text("Internal error", 500);
    return c.var.render(t("err.generic"), <div class="narrow"><h1>{t("err.generic")}</h1></div>, { status: 500, noindex: true });
  });

  return app;
}

import { Hono } from "hono";
import { fileURLToPath } from "node:url";
import type { Child } from "hono/jsx";
import { ForumError, type Ctx } from "../forum/types.js";
import { pickLocale, translator } from "../lib/i18n.js";
import { mcpRoutes } from "../mcp/routes.js";
import type { AppEnv } from "./env.js";
import { Layout } from "./layout.js";
import { accountRoutes } from "./routes/account.js";
import { adminRoutes } from "./routes/admin.js";
import { authRoutes } from "./routes/auth.js";
import { miscRoutes } from "./routes/misc.js";
import { moderationRoutes } from "./routes/moderation.js";
import { postingRoutes } from "./routes/posting.js";
import { publicRoutes } from "./routes/public.js";
import { checkCsrf, csrfToken, loadSession } from "./security.js";

export const PUBLIC_DIR = fileURLToPath(new URL("../../public/", import.meta.url));

/** Machine endpoints: no session cookies, no CSRF form token. */
const MACHINE = /^\/(mcp|oauth\/(token|register|revoke)|\.well-known\/|unsubscribe)/;

const DEFAULT_CSP =
  "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline' https:; font-src 'self' https: data:; " +
  "script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'";

export function createApp(ctx: Ctx): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const csp = process.env.MCPBB_CSP ?? DEFAULT_CSP;
  const maxBody = ctx.config.uploads.maxBytes * 10 + 1024 * 1024;

  app.use("*", async (c, next) => {
    // client IP: from the proxy header only when told to trust it
    const fwd = ctx.config.trustProxy ? c.req.header("x-forwarded-for")?.split(",")[0]?.trim() : undefined;
    const incoming = (c.env as any)?.incoming;
    c.set("ip", fwd || incoming?.socket?.remoteAddress || "");

    const path = c.req.path;
    if (path.length > 1 && path.endsWith("/") && c.req.method === "GET") {
      const u = new URL(c.req.url);
      return c.redirect(path.replace(/\/+$/, "") + u.search, 301);
    }

    const machine = MACHINE.test(path);
    const session = machine && !path.startsWith("/unsubscribe") ? null : loadSession(ctx, c);
    const user = session?.user ?? null;
    const locale = user?.locale || pickLocale(c.req.header("accept-language"), ctx.settings.get("board.locale"));
    c.set("user", user);
    c.set("locale", locale);
    c.set("t", translator(locale));
    c.set("csrf", machine ? "" : csrfToken(ctx, c, session));
    c.set("render", (title: string, body: Child, opts?: { status?: number; noindex?: boolean }) =>
      c.html(<Layout ctx={ctx} c={c} title={title} noindex={opts?.noindex}>{body}</Layout>, (opts?.status ?? 200) as any),
    );

    if (c.req.method === "POST" && !machine) {
      // the body size limit for all form posts (uploads included) is enforced here, before parsing
      const type = c.req.header("content-type") ?? "";
      const lenHeader = c.req.header("content-length");
      if (lenHeader === undefined && type.includes("multipart")) return c.text("Length required", 411);
      if (Number(lenHeader ?? 0) > maxBody) return c.text("Payload too large", 413);
      let token: string | undefined;
      if (type.includes("form")) {
        const body = await c.req.parseBody({ all: true });
        token = typeof body._csrf === "string" ? body._csrf : undefined;
      } else {
        token = c.req.header("x-csrf-token");
      }
      if (!checkCsrf(ctx, c, session, token)) {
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

  app.route("/", miscRoutes(ctx, PUBLIC_DIR));
  app.route("/", mcpRoutes(ctx));
  app.route("/", authRoutes(ctx));
  app.route("/", accountRoutes(ctx));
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
        return c.redirect(`/login?next=${encodeURIComponent(c.req.path)}`);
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

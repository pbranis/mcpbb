import { Hono } from "hono";
import { ForumError, type Ctx, type User } from "../../forum/types.js";
import { mcpScopesOf, setPassword, validateEmail } from "../../forum/users.js";
import { topicPath } from "../../forum/urls.js";
import { SUPPORTED_LOCALES, t as tr } from "../../lib/i18n.js";
import { verifyPassword } from "../../lib/password.js";
import { limiter } from "../../lib/ratelimit.js";
import { createApiToken, listApiTokens, listGrants, revokeApiToken, revokeGrant } from "../../mcp/tokens.js";
import type { AppEnv, C } from "../env.js";
import { ErrorBox, Hidden, Time } from "../layout.js";
import { issueToken } from "../security.js";

const str = (v: unknown) => (typeof v === "string" ? v : "");
const LANG_NAMES: Record<string, string> = { en: "English", cs: "Čeština" };

export function accountRoutes(ctx: Ctx) {
  const app = new Hono<AppEnv>();

  app.use("/settings/*", async (c, next) => {
    if (!c.var.user) return c.redirect(`/login?next=${encodeURIComponent(c.req.path)}`);
    await next();
  });
  app.use("/settings", async (c, next) => {
    if (!c.var.user) return c.redirect(`/login?next=/settings`);
    await next();
  });

  const page = (c: C, extra: { error?: string | null; token?: string | null } = {}, status = 200) => {
    const t = c.var.t;
    const u = c.var.user as User;
    const identities = ctx.db.all<{ provider: string; email: string | null; created_at: number }>("SELECT provider, email, created_at FROM user_identities WHERE user_id = ?", u.id);
    const subs = ctx.db.all<{ id: number; subject: string; slug: string }>(
      "SELECT t.id, t.subject, t.slug FROM subscriptions s JOIN topics t ON t.id = s.topic_id WHERE s.user_id = ? AND t.status = 'visible' ORDER BY t.last_post_at DESC LIMIT 100", u.id,
    );
    const scopes = [...mcpScopesOf(u)];
    const grants = scopes.length ? listGrants(ctx, u.id) : [];
    const tokens = scopes.length ? listApiTokens(ctx, u.id) : [];
    return c.var.render(t("profile.settings"), (
      <div class="narrow wide">
        <h1>{t("profile.settings")}</h1>
        <ErrorBox message={extra.error} />

        <form method="post" action="/settings" class="card">
          <Hidden c={c} />
          <label class="field"><span>{t("profile.language")}</span>
            <select name="locale">
              <option value="">{t("profile.language_auto")}</option>
              {SUPPORTED_LOCALES.map((l) => <option value={l} selected={u.locale === l}>{LANG_NAMES[l] ?? l}</option>)}
            </select>
          </label>
          <label class="check"><input type="checkbox" name="notify_replies" value="1" checked={!!u.notify_replies} /> {t("profile.notify_replies")}</label>
          <div class="actions"><button class="button">{t("admin.save")}</button></div>
        </form>

        <form method="post" action="/settings/email" class="card">
          <Hidden c={c} />
          <h2 class="card-title">{t("profile.email_section")}</h2>
          <label class="field"><span>{t("auth.email")}</span><input name="email" type="email" required value={u.email ?? ""} /></label>
          <div class="actions"><button class="button ghost">{t("admin.save")}</button></div>
        </form>

        <form method="post" action="/settings/password" class="card">
          <Hidden c={c} />
          <h2 class="card-title">{t("profile.change_password")}</h2>
          {u.password_hash
            ? <label class="field"><span>{t("profile.current_password")}</span><input name="current" type="password" required autocomplete="current-password" /></label>
            : <p class="help">{t("profile.password_none")}</p>}
          <label class="field"><span>{t("auth.new_password")}</span><input name="password" type="password" required minlength={8} autocomplete="new-password" /></label>
          <label class="field"><span>{t("auth.password_confirm")}</span><input name="password2" type="password" required minlength={8} autocomplete="new-password" /></label>
          <div class="actions"><button class="button ghost">{t("auth.set_password")}</button></div>
        </form>

        {identities.length > 0 && (
          <section class="card">
            <h2 class="card-title">{t("profile.connected")}</h2>
            <ul>{identities.map((i) => <li>{i.provider} {i.email && <span class="muted">({i.email})</span>}</li>)}</ul>
          </section>
        )}

        <section class="card">
          <h2 class="card-title">{t("profile.subscriptions")}</h2>
          {subs.length === 0 ? <p class="empty">{t("profile.no_subscriptions")}</p> : (
            <ul class="plain">
              {subs.map((s) => (
                <li>
                  <a href={topicPath(s)}>{s.subject}</a>{" "}
                  <form method="post" action={`/topic/${s.id}/subscribe`} class="inline"><Hidden c={c} /><button class="link small" name="on" value="0">{t("topic.unsubscribe")}</button></form>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section class="card">
          <h2 class="card-title">{t("profile.mcp")}</h2>
          {scopes.length === 0 ? <p class="muted">{t("profile.mcp_none")}</p> : (
            <>
              <p>{t("profile.mcp_intro")}</p>
              <p><code class="copy">{ctx.config.publicUrl}/mcp</code></p>
              <p class="muted small">{t("profile.mcp_scopes", { scopes: scopes.join(", ") })}</p>
              <h3>{t("profile.apps")}</h3>
              {grants.length === 0 ? <p class="empty">{t("profile.no_apps")}</p> : (
                <ul class="plain">
                  {grants.map((g) => (
                    <li>
                      <strong>{g.client_name}</strong> <span class="muted small">{g.scopes} · {g.last_used_at ? <>{t("profile.last_used", { date: "" })}<Time c={c} ts={g.last_used_at} /></> : t("profile.never_used")}</span>{" "}
                      <form method="post" action={`/settings/grants/${encodeURIComponent(g.id)}/revoke`} class="inline"><Hidden c={c} /><button class="link small danger">{t("profile.revoke")}</button></form>
                    </li>
                  ))}
                </ul>
              )}
              <h3>{t("profile.tokens")}</h3>
              <p class="muted small">{t("profile.tokens_intro")}</p>
              {extra.token && (
                <p class="notice ok">{t("profile.token_created")}<br /><code class="copy">{extra.token}</code></p>
              )}
              {tokens.length > 0 && (
                <ul class="plain">
                  {tokens.map((k) => (
                    <li>
                      <strong>{k.name}</strong> <span class="muted small">{k.scopes} · {k.last_used_at ? <>{t("profile.last_used", { date: "" })}<Time c={c} ts={k.last_used_at} /></> : t("profile.never_used")}</span>{" "}
                      <form method="post" action={`/settings/tokens/${k.id}/revoke`} class="inline"><Hidden c={c} /><button class="link small danger">{t("profile.revoke")}</button></form>
                    </li>
                  ))}
                </ul>
              )}
              <form method="post" action="/settings/tokens" class="row-form">
                <Hidden c={c} />
                <input name="name" required maxlength={60} placeholder={t("profile.token_name")} />
                {scopes.map((s) => <label class="small"><input type="checkbox" name="scope" value={s} checked={s !== "forum.moderate"} /> {s}</label>)}
                <button class="button ghost small">{t("profile.token_create")}</button>
              </form>
            </>
          )}
        </section>
      </div>
    ), { status, noindex: true });
  };

  app.get("/settings", (c) => page(c));

  app.post("/settings", async (c) => {
    const u = c.var.user!;
    const body = await c.req.parseBody();
    const locale = str(body.locale);
    ctx.db.run(
      "UPDATE users SET locale = ?, notify_replies = ? WHERE id = ?",
      SUPPORTED_LOCALES.includes(locale) ? locale : null, str(body.notify_replies) === "1" ? 1 : 0, u.id,
    );
    return c.redirect("/settings?notice=profile.saved");
  });

  app.post("/settings/email", async (c) => {
    const u = c.var.user!;
    const body = await c.req.parseBody();
    const email = str(body.email).trim();
    if (email.toLowerCase() === (u.email ?? "").toLowerCase()) return c.redirect("/settings");
    if (!limiter.hit(`email-change:${u.id}`, 5, 3600)) return page(c, { error: c.var.t("err.rate_limited") }, 429);
    try {
      validateEmail(ctx, email, u.id);
    } catch (e) {
      if (e instanceof ForumError) return page(c, { error: c.var.t(`err.${e.message}`) }, e.status);
      throw e;
    }
    const token = issueToken(ctx, "email_change", u.id, 86400, email);
    const loc = u.locale || c.var.locale;
    ctx.mail.enqueue({
      to: email,
      subject: tr(loc, "mail.email_change_subject"),
      text: tr(loc, "mail.email_change_body", { name: u.username, board: ctx.settings.get("board.title"), url: `${ctx.config.publicUrl}/verify-email?token=${token}` }),
    });
    return c.redirect("/settings?notice=profile.email_change_sent");
  });

  app.post("/settings/password", async (c) => {
    const u = c.var.user!;
    const body = await c.req.parseBody();
    if (!limiter.hit(`pw-change:${u.id}`, 10, 3600)) return page(c, { error: c.var.t("err.rate_limited") }, 429);
    if (u.password_hash && !verifyPassword(str(body.current), u.password_hash).ok) return page(c, { error: c.var.t("err.login_failed") }, 400);
    if (str(body.password) !== str(body.password2)) return page(c, { error: c.var.t("err.password_mismatch") }, 400);
    try {
      setPassword(ctx, u.id, str(body.password));
    } catch (e) {
      if (e instanceof ForumError) return page(c, { error: c.var.t(`err.${e.message}`) }, e.status);
      throw e;
    }
    // setPassword signs out all sessions; log this browser back in
    const { createSession } = await import("../security.js");
    createSession(ctx, c, ctx.db.get<User>("SELECT * FROM users WHERE id = ?", u.id)!);
    return c.redirect("/settings?notice=profile.saved");
  });

  app.post("/settings/tokens", async (c) => {
    const u = c.var.user!;
    const body = await c.req.parseBody({ all: true });
    const scopes = (Array.isArray(body.scope) ? body.scope : body.scope ? [body.scope] : []).map(String);
    try {
      const token = createApiToken(ctx, u, str(body.name).trim() || "token", scopes);
      return page(c, { token });
    } catch (e) {
      if (e instanceof ForumError) return page(c, { error: c.var.t(`err.${e.message}`) }, e.status);
      throw e;
    }
  });

  app.post("/settings/tokens/:id/revoke", (c) => {
    revokeApiToken(ctx, c.var.user!.id, Number(c.req.param("id")));
    return c.redirect("/settings");
  });

  app.post("/settings/grants/:id/revoke", (c) => {
    revokeGrant(ctx, c.var.user!.id, c.req.param("id"));
    return c.redirect("/settings");
  });

  return app;
}

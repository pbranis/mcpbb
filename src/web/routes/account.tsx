import { Hono } from "hono";
import { ForumError, type Ctx, type User } from "../../forum/types.js";
import { mcpScopesOf, setPassword, validateEmail } from "../../forum/users.js";
import { topicPath, userPath } from "../../forum/urls.js";
import { LANG_NAMES, SUPPORTED_LOCALES, t as tr } from "../../lib/i18n.js";
import { verifyPassword } from "../../lib/password.js";
import { limiter } from "../../lib/ratelimit.js";
import { createApiToken, listApiTokens, listGrants, revokeApiToken, revokeGrant } from "../../mcp/tokens.js";
import type { AppEnv, C } from "../env.js";
import { Callout, ErrorBox, Hidden, Time } from "../layout.js";
import { Empty, PageHead, SettingsSection } from "../components.js";
import { Icon } from "../icons.js";
import { issueToken } from "../security.js";
import { AVATAR_MAX_BYTES, removeAvatar, saveAvatar, setSignature, SIGNATURE_LIMITS } from "../../forum/profile.js";
import { Avatar } from "../icons.js";

const str = (v: unknown) => (typeof v === "string" ? v : "");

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
      <>
        <PageHead
          title={t("profile.settings")}
          actions={<a class="btn btn-secondary" href={userPath(u)}><Icon name="user" />{t("profile.view_profile")}</a>}
        />
        <ErrorBox message={extra.error} />
        <div class="settings">
          <SettingsSection title={t("profile.preferences")} desc={t("profile.preferences_desc")}>
            <form method="post" action="/settings" class="card">
              <Hidden c={c} />
              <label class="field"><span class="label">{t("profile.language")}</span>
                <select name="locale">
                  <option value="">{t("profile.language_auto")}</option>
                  {SUPPORTED_LOCALES.map((l) => <option value={l} selected={u.locale === l}>{LANG_NAMES[l] ?? l}</option>)}
                </select>
              </label>
              <label class="check"><input type="checkbox" name="notify_replies" value="1" checked={!!u.notify_replies} /> {t("profile.notify_replies")}</label>
              <div class="card-foot"><button class="btn btn-primary">{t("admin.save")}</button></div>
            </form>
          </SettingsSection>

          {(ctx.settings.bool("avatars.enabled") || ctx.settings.bool("signatures.enabled")) && (
            <SettingsSection title={t("profile.look")} desc={t("profile.look_desc")}>
              {ctx.settings.bool("avatars.enabled") && (
                <form method="post" action="/settings/avatar" class="card" enctype="multipart/form-data">
                  <Hidden c={c} />
                  <div class="row-form">
                    <Avatar name={u.username} size={56} file={u.avatar} />
                    <label class="field grow"><span class="label">{t("profile.avatar")}</span>
                      <input type="file" name="avatar" accept="image/png,image/jpeg,image/gif,image/webp" />
                      <span class="help">{t("profile.avatar_help", { kb: Math.round(AVATAR_MAX_BYTES / 1024) })}</span>
                    </label>
                  </div>
                  <div class="card-foot">
                    {u.avatar && <button class="btn btn-ghost" name="remove" value="1">{t("editor.remove")}</button>}
                    <button class="btn btn-secondary">{t("profile.avatar_upload")}</button>
                  </div>
                </form>
              )}
              {ctx.settings.bool("signatures.enabled") && (
                <form method="post" action="/settings/signature" class="card">
                  <Hidden c={c} />
                  <label class="field"><span class="label">{t("profile.signature")}</span>
                    <textarea name="signature" rows={3} maxlength={SIGNATURE_LIMITS.chars}>{u.signature ?? ""}</textarea>
                    <span class="help">{t("profile.signature_help", { chars: SIGNATURE_LIMITS.chars, lines: SIGNATURE_LIMITS.lines })}{!u.trusted && <> {t("profile.signature_untrusted")}</>}</span>
                  </label>
                  <div class="card-foot"><button class="btn btn-secondary">{t("admin.save")}</button></div>
                </form>
              )}
            </SettingsSection>
          )}

          <SettingsSection title={t("profile.email_section")} desc={t("profile.email_desc")}>
            <form method="post" action="/settings/email" class="card">
              <Hidden c={c} />
              <label class="field"><span class="label">{t("auth.email")}</span><input class="input" name="email" type="email" required value={u.email ?? ""} /></label>
              <div class="card-foot"><button class="btn btn-secondary">{t("profile.change_email")}</button></div>
            </form>
          </SettingsSection>

          <SettingsSection title={t("profile.change_password")} desc={u.password_hash ? t("auth.password_help") : t("profile.password_none")}>
            <form method="post" action="/settings/password" class="card">
              <Hidden c={c} />
              {u.password_hash && <label class="field"><span class="label">{t("profile.current_password")}</span><input class="input" name="current" type="password" required autocomplete="current-password" /></label>}
              <div class="field-pair">
                <label class="field"><span class="label">{t("auth.new_password")}</span><input class="input" name="password" type="password" required minlength={8} autocomplete="new-password" /></label>
                <label class="field"><span class="label">{t("auth.password_confirm")}</span><input class="input" name="password2" type="password" required minlength={8} autocomplete="new-password" /></label>
              </div>
              <div class="card-foot"><button class="btn btn-secondary">{t("auth.set_password")}</button></div>
            </form>
          </SettingsSection>

          {identities.length > 0 && (
            <SettingsSection title={t("profile.connected")}>
              <div class="card list-card">
                {identities.map((i) => (
                  <div class="list-row"><Icon name="link" /><strong class="cap">{i.provider}</strong>{i.email && <span class="muted">{i.email}</span>}</div>
                ))}
              </div>
            </SettingsSection>
          )}

          <SettingsSection title={t("profile.subscriptions")} desc={t("profile.subscriptions_desc")}>
            {subs.length === 0 ? <Empty icon="bell">{t("profile.no_subscriptions")}</Empty> : (
              <div class="card list-card">
                {subs.map((s) => (
                  <div class="list-row">
                    <a href={topicPath(s)} class="truncate grow">{s.subject}</a>
                    <form method="post" action={`/topic/${s.id}/subscribe`}><Hidden c={c} /><button class="btn btn-ghost btn-sm" name="on" value="0"><Icon name="bellOff" />{t("profile.stop")}</button></form>
                  </div>
                ))}
              </div>
            )}
          </SettingsSection>

          <SettingsSection title={t("profile.mcp")} desc={scopes.length ? t("profile.mcp_intro") : t("profile.mcp_none")}>
            {scopes.length > 0 && (
              <div class="card">
                <div class="mcp-url">
                  <code class="copy">{ctx.config.publicUrl}/mcp</code>
                  <div class="chips">{scopes.map((s) => <span class="chip chip-accent">{s}</span>)}</div>
                </div>
                <h3>{t("profile.apps")}</h3>
                {grants.length === 0 ? <p class="muted small">{t("profile.no_apps")}</p> : (
                  <div class="list-card inset">
                    {grants.map((g) => (
                      <div class="list-row">
                        <Icon name="sparkles" />
                        <strong>{g.client_name}</strong>
                        <span class="muted small grow">{g.scopes} · {g.last_used_at ? <>{t("profile.last_used", { date: "" })}<Time c={c} ts={g.last_used_at} /></> : t("profile.never_used")}</span>
                        <form method="post" action={`/settings/grants/${encodeURIComponent(g.id)}/revoke`}><Hidden c={c} /><button class="btn btn-ghost btn-sm danger-text">{t("profile.revoke")}</button></form>
                      </div>
                    ))}
                  </div>
                )}
                <h3>{t("profile.tokens")}</h3>
                <p class="muted small">{t("profile.tokens_intro")}</p>
                {extra.token && <Callout kind="ok">{t("profile.token_created")}<br /><code class="copy">{extra.token}</code></Callout>}
                {tokens.length > 0 && (
                  <div class="list-card inset">
                    {tokens.map((k) => (
                      <div class="list-row">
                        <Icon name="code" />
                        <strong>{k.name}</strong>
                        <span class="muted small grow">{k.scopes} · {k.last_used_at ? <>{t("profile.last_used", { date: "" })}<Time c={c} ts={k.last_used_at} /></> : t("profile.never_used")}</span>
                        <form method="post" action={`/settings/tokens/${k.id}/revoke`}><Hidden c={c} /><button class="btn btn-ghost btn-sm danger-text">{t("profile.revoke")}</button></form>
                      </div>
                    ))}
                  </div>
                )}
                <form method="post" action="/settings/tokens" class="token-form">
                  <Hidden c={c} />
                  <input class="input" name="name" required maxlength={60} placeholder={t("profile.token_name")} />
                  <div class="chips">{scopes.map((s) => <label class="check-inline"><input type="checkbox" name="scope" value={s} checked={s !== "forum.moderate"} /> {s}</label>)}</div>
                  <button class="btn btn-secondary">{t("profile.token_create")}</button>
                </form>
              </div>
            )}
          </SettingsSection>
        </div>
      </>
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

  app.post("/settings/avatar", async (c) => {
    const u = c.var.user!;
    if (!ctx.settings.bool("avatars.enabled")) throw new ForumError("forbidden", "forbidden");
    const body = await c.req.parseBody();
    if (str(body.remove) === "1") {
      removeAvatar(ctx, u.id);
      return c.redirect("/settings?notice=profile.saved");
    }
    const f = body.avatar;
    if (!f || typeof f === "string" || f.size === 0) return c.redirect("/settings");
    if (!limiter.hit(`avatar:${u.id}`, 10, 3600)) return page(c, { error: c.var.t("err.rate_limited") }, 429);
    try {
      saveAvatar(ctx, u.id, new Uint8Array(await f.arrayBuffer()));
    } catch (e) {
      if (e instanceof ForumError) return page(c, { error: c.var.t(`err.${e.message}`) }, e.status);
      throw e;
    }
    return c.redirect("/settings?notice=profile.saved");
  });

  app.post("/settings/signature", async (c) => {
    const u = c.var.user!;
    if (!ctx.settings.bool("signatures.enabled")) throw new ForumError("forbidden", "forbidden");
    const body = await c.req.parseBody();
    try {
      setSignature(ctx, u, str(body.signature));
    } catch (e) {
      if (e instanceof ForumError) return page(c, { error: c.var.t(`err.${e.message}`) }, e.status);
      throw e;
    }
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
      text: tr(loc, "mail.email_change_body", { name: u.username, board: ctx.settings.localized("board.title", loc), url: `${ctx.config.publicUrl}/verify-email?token=${token}` }),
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

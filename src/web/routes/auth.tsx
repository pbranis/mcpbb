import { Hono } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { raw } from "hono/html";
import { now } from "../../db/index.js";
import { authenticateAsync, createUser, getUser, getUserByEmail, setPassword, validateEmail, validatePassword, validateUsername } from "../../forum/users.js";
import { ForumError, type Ctx, type User } from "../../forum/types.js";
import { t as tr } from "../../lib/i18n.js";
import { beginLogin, finishLogin, providers, seal, unseal, type ProviderId } from "../../lib/oidc.js";
import { limiter } from "../../lib/ratelimit.js";
import { escapeHtml } from "../../lib/text.js";
import { randomToken, safeEqual, safeNext } from "../../lib/util.js";
import type { AppEnv, C } from "../env.js";
import { AuthCard, BotFields } from "../components.js";
import { Callout, ErrorBox, Hidden } from "../layout.js";
import { Icon, ProviderLogo } from "../icons.js";
import { checkFormStamp, checkPow, consumeToken, createSession, destroySession, issueToken, peekToken, powChallenge } from "../security.js";

const OIDC_COOKIE = "mcpbb_oidc";
const str = (v: unknown) => (typeof v === "string" ? v : "");

export function sendVerification(ctx: Ctx, user: User): void {
  if (!user.email) return;
  const token = issueToken(ctx, "verify", user.id, 3 * 86400);
  const loc = user.locale || ctx.settings.get("board.locale");
  const board = ctx.settings.localized("board.title", loc);
  ctx.mail.enqueue({
    to: user.email,
    subject: tr(loc, "mail.verify_subject", { board }),
    text: tr(loc, "mail.verify_body", { name: user.username, url: `${ctx.config.publicUrl}/verify?token=${token}` }),
  });
}

export function authRoutes(ctx: Ctx) {
  const app = new Hono<AppEnv>();
  // A fresh install has no administrator. Only whoever holds this link (printed in the server
  // log) may create it, so a stranger who finds the site first cannot take it over.
  const noUsers = () => (ctx.db.value<number>("SELECT COUNT(*) FROM users") ?? 0) === 0;
  const setupToken = randomToken(18);
  if (noUsers()) console.log(`No administrator yet. Create one at ${ctx.config.publicUrl}/register?setup=${setupToken} (or: mcpbb create-admin)`);
  const secure = ctx.config.publicUrl.startsWith("https://");

  function ProviderButtons({ c, next }: { c: C; next: string }) {
    const list = providers(ctx.config);
    if (!list.length) return null;
    return (
      <div class="providers">
        {list.map((p) => (
          <a class="btn btn-secondary provider" href={`/auth/${p.id}?next=${encodeURIComponent(next)}`}><ProviderLogo id={p.id} />{c.var.t("auth.continue_with", { provider: p.label })}</a>
        ))}
        <p class="or">{c.var.t("auth.or")}</p>
      </div>
    );
  }

  // ------------------------------------------------------------------ login
  const loginPage = (c: C, v: { login?: string; error?: string | null; next?: string } = {}, status = 200) => {
    const t = c.var.t;
    const next = safeNext(v.next ?? c.req.query("next"));
    return c.var.render(t("auth.login_title"), (
      <AuthCard
        title={t("auth.welcome_back")}
        sub={t("auth.login_sub", { board: c.var.lx.board("board.title") })}
        foot={ctx.settings.bool("registration.open") ? raw(t("auth.no_account", { link: `<a href="/register">${escapeHtml(t("nav.register"))}</a>` })) : undefined}
      >
        <ProviderButtons c={c} next={next} />
        <form method="post" action="/login">
          <Hidden c={c} />
          <input type="hidden" name="next" value={next} />
          <ErrorBox message={v.error} />
          <label class="field"><span class="label">{t("auth.login_name")}</span><input class="input" name="login" required autocomplete="username" value={v.login ?? ""} autofocus /></label>
          <div class="field">
            <div class="label-row"><label for="password" class="label">{t("auth.password")}</label><a href="/reset" class="small">{t("auth.forgot")}</a></div>
            <input class="input" id="password" name="password" type="password" required autocomplete="current-password" />
          </div>
          <button class="btn btn-primary btn-block btn-lg">{t("auth.login")}</button>
        </form>
        <p class="auth-note"><Icon name="info" size={14} />{t("auth.legacy_note")}</p>
      </AuthCard>
    ), { status, noindex: true, layout: "plain" });
  };

  app.get("/login", (c) => (c.var.user ? c.redirect(safeNext(c.req.query("next"))) : loginPage(c)));

  app.post("/login", async (c) => {
    const body = await c.req.parseBody();
    const login = str(body.login).trim();
    const next = safeNext(str(body.next));
    // Only failures count against an account, and per account + address, so nobody can lock
    // another member out by typing wrong passwords; a high per-account cap still stops guessing.
    const who = login.toLowerCase();
    const pairKey = `login-fail:${who}:${c.var.ip}`, userKey = `login-fail-user:${who}`;
    if (!limiter.hit(`login:${c.var.ip}`, 30, 900) || limiter.count(pairKey, 900) >= 10 || limiter.count(userKey, 3600) >= 100) {
      return loginPage(c, { login, next, error: c.var.t("err.rate_limited") }, 429);
    }
    try {
      const user = await authenticateAsync(ctx, login, str(body.password)).catch((e) => {
        if (e instanceof ForumError && e.message === "login_failed") {
          limiter.hit(pairKey, 1000, 900);
          limiter.hit(userKey, 1000, 3600);
        }
        throw e;
      });
      limiter.reset(pairKey);
      if (user.status === "pending") return loginPage(c, { login, next, error: c.var.t("auth.pending") }, 403);
      createSession(ctx, c, user);
      return c.redirect(next);
    } catch (e) {
      if (e instanceof ForumError) return loginPage(c, { login, next, error: c.var.t(`err.${e.message}`) }, e.status);
      throw e;
    }
  });

  app.post("/logout", (c) => {
    destroySession(ctx, c);
    return c.redirect("/");
  });

  // ------------------------------------------------------------------ register
  /** proof-of-work fields, solved by public/app.js (see checkPow) */
  const PowFields = () => {
    const bits = ctx.settings.int("registration.pow_bits");
    if (bits <= 0) return null;
    const challenge = powChallenge(ctx);
    return (
      <>
        <input type="hidden" name="_powc" value={challenge} />
        <input type="hidden" name="_pow" value="" data-challenge={challenge} data-bits={String(bits)} />
      </>
    );
  };

  const registerPage = (c: C, v: { username?: string; email?: string; error?: string | null; setup?: string } = {}, status = 200) => {
    const t = c.var.t;
    const setup = v.setup ?? c.req.query("setup") ?? "";
    if (noUsers() && !safeEqual(setup, setupToken)) {
      return c.var.render(t("auth.register_title"), <AuthCard title={t("auth.register_title")}><Callout kind="info">{t("auth.setup_needed")}</Callout></AuthCard>, { status: 403, noindex: true, layout: "plain" });
    }
    if (!ctx.settings.bool("registration.open") && !noUsers()) {
      return c.var.render(t("auth.register_title"), <AuthCard title={t("auth.register_title")}><Callout kind="info">{t("auth.registration_closed")}</Callout></AuthCard>, { status: 403, noindex: true, layout: "plain" });
    }
    return c.var.render(t("auth.register_title"), (
      <AuthCard
        title={t("auth.register_title")}
        sub={t("auth.register_sub")}
        foot={raw(t("auth.have_account", { link: `<a href="/login">${escapeHtml(t("nav.login"))}</a>` }))}
      >
        <ProviderButtons c={c} next="/" />
        <form method="post" action="/register">
          <Hidden c={c} />
          <BotFields ctx={ctx} />
          {noUsers() ? <input type="hidden" name="setup" value={setup} /> : <PowFields />}
          {!noUsers() && ctx.settings.int("registration.pow_bits") > 0 && <noscript><Callout kind="warn">{t("auth.js_needed")}</Callout></noscript>}
          <ErrorBox message={v.error} />
          <label class="field"><span class="label">{t("auth.username")}</span><input class="input" name="username" required minlength={3} maxlength={25} autocomplete="username" value={v.username ?? ""} /><span class="help">{t("auth.username_help")}</span></label>
          <label class="field"><span class="label">{t("auth.email")}</span><input class="input" name="email" type="email" required autocomplete="email" value={v.email ?? ""} /><span class="help">{t("auth.email_help")}</span></label>
          <div class="field-pair">
            <label class="field"><span class="label">{t("auth.password")}</span><input class="input" name="password" type="password" required minlength={8} autocomplete="new-password" /></label>
            <label class="field"><span class="label">{t("auth.password_confirm")}</span><input class="input" name="password2" type="password" required minlength={8} autocomplete="new-password" /></label>
          </div>
          <p class="help field-help">{t("auth.password_help")}</p>
          <button class="btn btn-primary btn-block btn-lg">{t("auth.register")}</button>
        </form>
      </AuthCard>
    ), { status, noindex: true, layout: "plain" });
  };

  app.get("/register", (c) => (c.var.user ? c.redirect("/") : registerPage(c)));

  app.post("/register", async (c) => {
    const body = await c.req.parseBody();
    const setup = str(body.setup);
    const firstRun = noUsers();
    if (firstRun && !safeEqual(setup, setupToken)) return registerPage(c, { setup });
    if (!firstRun && !ctx.settings.bool("registration.open")) return registerPage(c);
    const username = str(body.username).trim(), email = str(body.email).trim(), password = str(body.password);
    const fail = (key: string, status = 400) => registerPage(c, { username, email, setup, error: c.var.t(`err.${key}`) }, status);
    const stamp = checkFormStamp(ctx, body as Record<string, unknown>, 4);
    if (stamp === "bot") return fail("spam_check");
    if (stamp === "fast") return fail("too_fast");
    if (!firstRun) {
      const pow = checkPow(ctx, str(body._powc), str(body._pow), ctx.settings.int("registration.pow_bits"));
      if (pow !== "ok") return fail(pow === "missing" ? "browser_check" : "spam_check");
    }
    if (!limiter.hit(`register:${c.var.ip}`, 5, 3600)) return fail("rate_limited", 429);
    if (password !== str(body.password2)) return fail("password_mismatch");
    try {
      validateUsername(ctx, username);
      validateEmail(ctx, email);
      validatePassword(password);
      if (ctx.db.get("SELECT 1 FROM bans WHERE kind = 'ip' AND value = ?", c.var.ip)) throw new ForumError("forbidden", "email_banned");
      if (firstRun) {
        // the installer, holding the setup link from the server log
        const admin = createUser(ctx, { username, email, password, role: "admin", emailVerified: true, locale: c.var.locale });
        createSession(ctx, c, admin);
        return c.redirect("/admin");
      }
      const user = createUser(ctx, { username, email, password, status: "pending", locale: c.var.locale });
      sendVerification(ctx, user);
      return c.var.render(c.var.t("auth.register_title"), (
        <AuthCard title={c.var.t("auth.check_inbox")}><div class="auth-icon"><Icon name="checkCircle" size={28} /></div><p class="auth-text">{c.var.t("auth.verify_sent", { email })}</p></AuthCard>
      ), { noindex: true, layout: "plain" });
    } catch (e) {
      if (e instanceof ForumError) return fail(e.message, e.status);
      throw e;
    }
  });

  app.get("/verify", (c) => {
    const row = consumeToken(ctx, "verify", c.req.query("token") ?? "");
    if (!row) return c.redirect("/login?error=token_invalid");
    const user = getUser(ctx, row.user_id);
    if (!user || user.status === "banned" || user.status === "deleted") return c.redirect("/login?error=token_invalid");
    ctx.db.run("UPDATE users SET email_verified = 1, status = 'active' WHERE id = ?", user.id);
    createSession(ctx, c, getUser(ctx, user.id)!);
    return c.redirect("/?notice=auth.verified");
  });

  app.get("/verify-email", (c) => {
    const row = consumeToken(ctx, "email_change", c.req.query("token") ?? "");
    if (!row?.data) return c.redirect("/settings?error=token_invalid");
    try {
      validateEmail(ctx, row.data, row.user_id);
    } catch {
      return c.redirect("/settings?error=email_taken");
    }
    ctx.db.run("UPDATE users SET email = ?, email_verified = 1 WHERE id = ?", row.data, row.user_id);
    return c.redirect("/settings?notice=profile.saved");
  });

  // ------------------------------------------------------------------ password reset
  app.get("/reset", (c) => {
    const t = c.var.t;
    const token = c.req.query("token");
    if (token) {
      if (!peekToken(ctx, "reset", token)) return c.redirect("/reset?error=token_invalid");
      return c.var.render(t("auth.reset_title"), (
        <AuthCard title={t("auth.reset_title")} sub={t("auth.password_help")}>
          <form method="post" action="/reset/set">
            <Hidden c={c} />
            <input type="hidden" name="token" value={token} />
            <label class="field"><span class="label">{t("auth.new_password")}</span><input class="input" name="password" type="password" required minlength={8} autocomplete="new-password" autofocus /></label>
            <label class="field"><span class="label">{t("auth.password_confirm")}</span><input class="input" name="password2" type="password" required minlength={8} autocomplete="new-password" /></label>
            <button class="btn btn-primary btn-block btn-lg">{t("auth.set_password")}</button>
          </form>
        </AuthCard>
      ), { noindex: true, layout: "plain" });
    }
    return c.var.render(t("auth.reset_title"), (
      <AuthCard title={t("auth.reset_title")} sub={t("auth.reset_intro")} foot={<a href="/login">← {t("nav.login")}</a>}>
        <form method="post" action="/reset">
          <Hidden c={c} />
          <label class="field"><span class="label">{t("auth.email")}</span><input class="input" name="email" type="email" required autocomplete="email" autofocus /></label>
          <button class="btn btn-primary btn-block btn-lg">{t("auth.reset_send")}</button>
        </form>
      </AuthCard>
    ), { noindex: true, layout: "plain" });
  });

  app.post("/reset", async (c) => {
    const body = await c.req.parseBody();
    const email = str(body.email).trim();
    if (limiter.hit(`reset:${c.var.ip}`, 5, 3600) && limiter.hit(`reset-mail:${email.toLowerCase()}`, 3, 3600)) {
      const user = getUserByEmail(ctx, email);
      if (user && (user.status === "active" || user.status === "pending")) {
        const token = issueToken(ctx, "reset", user.id, 2 * 3600);
        const loc = user.locale || c.var.locale;
        ctx.mail.enqueue({
          to: user.email!,
          subject: tr(loc, "mail.reset_subject", { board: ctx.settings.localized("board.title", loc) }),
          text: tr(loc, "mail.reset_body", { name: user.username, url: `${ctx.config.publicUrl}/reset?token=${token}` }),
        });
      }
    }
    // same answer whether or not the address exists
    return c.redirect("/login?notice=auth.reset_sent");
  });

  app.post("/reset/set", async (c) => {
    const body = await c.req.parseBody();
    const token = str(body.token);
    const pw = str(body.password);
    if (pw !== str(body.password2)) return c.redirect(`/reset?token=${encodeURIComponent(token)}&error=password_mismatch`);
    try {
      validatePassword(pw);
    } catch (e) {
      return c.redirect(`/reset?token=${encodeURIComponent(token)}&error=${(e as ForumError).message}`);
    }
    const row = consumeToken(ctx, "reset", token);
    if (!row) return c.redirect("/reset?error=token_invalid");
    setPassword(ctx, row.user_id, pw);
    // the link proves control of the mailbox, so it also activates a pending account
    ctx.db.run("UPDATE users SET email_verified = 1, status = CASE WHEN status = 'pending' THEN 'active' ELSE status END WHERE id = ?", row.user_id);
    return c.redirect("/login?notice=auth.reset_done");
  });

  // ------------------------------------------------------------------ OpenID Connect (Google, Microsoft, Apple)
  const redirectUri = (id: ProviderId) => `${ctx.config.publicUrl}/auth/${id}/callback`;
  const provider = (id: string) => providers(ctx.config).find((p) => p.id === id);

  app.get("/auth/:provider", async (c) => {
    const p = provider(c.req.param("provider"));
    if (!p) throw new ForumError("not_found", "not_found");
    const { url, pending } = await beginLogin(p, redirectUri(p.id), safeNext(c.req.query("next")));
    // Apple answers with a POST from appleid.apple.com, and browsers send a SameSite=Lax cookie
    // only with same-site POSTs. The cookie is sealed and lives ten minutes; the state inside it
    // is what ties the answer to this browser.
    setCookie(c, OIDC_COOKIE, seal(ctx.config.secret, pending), {
      path: "/auth", httpOnly: true, maxAge: 600,
      ...(p.formPost ? { sameSite: "None", secure: true } : { sameSite: "Lax", secure }),
    });
    return c.redirect(url);
  });

  // Apple: the answer is a form POST (exempt from the origin and CSRF checks in app.tsx, see FORM_POST_CALLBACK)
  app.post("/auth/:provider/callback", async (c) => {
    const p = provider(c.req.param("provider"));
    if (!p?.formPost) throw new ForumError("not_found", "not_found");
    const body = await c.req.parseBody();
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(body)) if (typeof v === "string") params.set(k, v);
    return callback(c, p, params);
  });

  app.get("/auth/:provider/callback", async (c) => {
    const p = provider(c.req.param("provider"));
    if (!p || p.formPost) throw new ForumError("not_found", "not_found");
    return callback(c, p, new URL(c.req.url).searchParams);
  });

  async function callback(c: C, p: NonNullable<ReturnType<typeof provider>>, params: URLSearchParams) {
    const t = c.var.t;
    const pending = unseal(ctx.config.secret, getCookie(c, OIDC_COOKIE) ?? "");
    deleteCookie(c, OIDC_COOKIE, { path: "/auth" });
    const fail = (detail: string) =>
      c.var.render(t("auth.login_title"), <AuthCard title={t("auth.login_title")} foot={<a href="/login">← {t("nav.login")}</a>}><Callout kind="bad">{t("err.provider", { provider: p.label, detail })}</Callout></AuthCard>, { status: 400, noindex: true, layout: "plain" });
    if (!pending || pending.p !== p.id) return fail("state");
    let id;
    try {
      id = await finishLogin(p, redirectUri(p.id), pending, params);
    } catch (e: any) {
      return fail(String(e?.message ?? e));
    }
    let user: User | undefined;
    const link = ctx.db.get<{ user_id: number }>("SELECT user_id FROM user_identities WHERE provider = ? AND subject = ?", p.id, id.subject);
    if (link) user = getUser(ctx, link.user_id);
    if (!user && id.logins.length) {
      // a login an administrator assigned to an existing member (mcpbb user <name> --sso provider:login)
      const marks = id.logins.map((l) => `login:${l}`);
      const pre = ctx.db.get<{ user_id: number }>(
        `SELECT user_id FROM user_identities WHERE provider = ? AND subject IN (${marks.map(() => "?").join(", ")})`, p.id, ...marks,
      );
      const member = pre ? getUser(ctx, pre.user_id) : undefined;
      if (member && member.status !== "banned" && member.status !== "deleted") {
        ctx.db.tx(() => {
          ctx.db.run("DELETE FROM user_identities WHERE provider = ? AND user_id = ? AND subject LIKE 'login:%'", p.id, member.id);
          ctx.db.run("INSERT OR IGNORE INTO user_identities (provider, subject, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)", p.id, id.subject, member.id, id.email, now());
        });
        user = member;
      }
    }
    if (!user && id.email && id.emailTrusted) {
      const byEmail = getUserByEmail(ctx, id.email);
      if (byEmail && byEmail.status !== "banned" && byEmail.status !== "deleted" && !(byEmail.email_verified && byEmail.status === "active")) {
        // Somebody registered this address but never confirmed it. The provider has just proved
        // who owns the mailbox, so the account goes to them — without the unconfirmed password
        // or any other way in that the registrant may have set up.
        ctx.db.tx(() => {
          ctx.db.run("UPDATE users SET password_hash = NULL, email_verified = 1, status = 'active' WHERE id = ?", byEmail.id);
          for (const table of ["sessions", "user_identities", "api_tokens", "oauth_grants", "tokens"]) {
            ctx.db.run(`DELETE FROM ${table} WHERE user_id = ?`, byEmail.id);
          }
        });
      }
      user = byEmail ? getUser(ctx, byEmail.id) : undefined;
      if (user) ctx.db.run("INSERT OR IGNORE INTO user_identities (provider, subject, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)", p.id, id.subject, user.id, id.email, now());
    }
    if (!user) {
      if (!ctx.settings.bool("registration.open")) return fail(t("auth.registration_closed"));
      const base = (id.name || id.email?.split("@")[0] || "user").replace(/[^\p{L}\p{N} ._-]+/gu, "").trim().slice(0, 20) || "user";
      let username = base.length >= 3 ? base : `${base}user`;
      for (let i = 2; ctx.db.get("SELECT 1 FROM users WHERE username = ?", username); i++) username = `${base.slice(0, 20)} ${i}`;
      // an address the provider does not vouch for is never stored: it could be someone else's
      const email = id.email && id.emailTrusted && !getUserByEmail(ctx, id.email) ? id.email : null;
      user = createUser(ctx, { username, email, emailVerified: !!email, locale: c.var.locale });
      ctx.db.run("INSERT INTO user_identities (provider, subject, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)", p.id, id.subject, user.id, id.email, now());
    }
    if (user.status === "banned" || user.status === "deleted") return fail(t("err.account_banned"));
    if (user.status === "pending") {
      // the provider vouched for the address
      ctx.db.run("UPDATE users SET status = 'active', email_verified = CASE WHEN ? THEN 1 ELSE email_verified END WHERE id = ?", id.emailTrusted ? 1 : 0, user.id);
      user = getUser(ctx, user.id)!;
    }
    createSession(ctx, c, user);
    // 303 after Apple's POST, so the browser follows with a GET
    return c.redirect(pending.next || "/", p.formPost ? 303 : 302);
  }

  return app;
}

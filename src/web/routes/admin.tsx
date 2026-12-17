import { Hono } from "hono";
import { now } from "../../db/index.js";
import { listAudit } from "../../forum/audit.js";
import { banUserAndPurge, deleteForum, listForums, saveCategory, saveForum } from "../../forum/content.js";
import {
  deleteGroup, forumGroupIds, forumModerators, getGroup, groupMembers, listGroups, saveGroup, setGroupMember, userGroups,
} from "../../forum/access.js";
import { getUserByName } from "../../forum/users.js";
import type { ForumAccess } from "../../forum/types.js";
import { ForumError, isAdmin, isMod, type Ctx, type Role, type User } from "../../forum/types.js";
import { adminUpdateUser, getUser, listUsers, MCP_SCOPES } from "../../forum/users.js";
import { postPath, userPath } from "../../forum/urls.js";
import { LANG_NAMES, SUPPORTED_LOCALES } from "../../lib/i18n.js";
import { parseTexts, type Texts } from "../../forum/l10n.js";
import { LOCALIZED_SETTINGS, SETTING_DEFAULTS, type SettingKey } from "../../lib/settings.js";
import { applySpamDecisions } from "../../lib/spam.js";
import { clampInt } from "../../lib/util.js";
import type { AppEnv, C } from "../env.js";
import { Hidden, Pager, Time } from "../layout.js";
import { Avatar, Icon } from "../icons.js";
import { SettingsSection } from "../components.js";

import type { Child } from "hono/jsx";

const str = (v: unknown) => (typeof v === "string" ? v : "");

function AdminShell({ c, on, children, title }: { c: C; on: string; children: Child; title?: Child }) {
  const t = c.var.t;
  const admin = isAdmin(c.var.user);
  const items: [string, string, string][] = admin
    ? [["/admin", "admin.settings", "settings"], ["/admin/forums", "admin.forums", "grid"], ["/admin/users", "admin.users", "users"], ["/admin/groups", "admin.groups", "users"], ["/admin/spam", "admin.spam", "shield"], ["/admin/audit", "admin.audit", "clock"]]
    : [["/admin/users", "admin.users", "users"]];
  return (
    <div class="admin">
      <aside class="admin-nav">
        <div class="admin-nav-title">{t("admin.title")}</div>
        <nav>
          {items.map(([href, key, icon]) => <a href={href} class={on === href ? "on" : undefined}><Icon name={icon} />{t(key)}</a>)}
          <a href="/moderation"><Icon name="inbox" />{t("nav.moderation")}</a>
        </nav>
      </aside>
      <div class="admin-main">
        {title !== undefined ? title : <h1 class="admin-h1">{t(items.find(([h]) => h === on)?.[1] ?? "admin.title")}</h1>}
        {children}
      </div>
    </div>
  );
}

export function adminRoutes(ctx: Ctx) {
  const app = new Hono<AppEnv>();

  // user pages are open to moderators (ban members); everything else to admins
  app.use("/admin/*", async (c, next) => {
    const u = c.var.user;
    const modOk = c.req.path.startsWith("/admin/users/") && isMod(u);
    if (!isAdmin(u) && !modOk) throw new ForumError(u ? "forbidden" : "unauthorized", u ? "forbidden" : "login_required");
    await next();
  });
  app.use("/admin", async (c, next) => {
    if (!isAdmin(c.var.user)) throw new ForumError(c.var.user ? "forbidden" : "unauthorized", c.var.user ? "forbidden" : "login_required");
    await next();
  });

  // ------------------------------------------------------------------ settings
  /** interface languages other than the board's own — the ones board texts can be translated into */
  const otherLocales = () => SUPPORTED_LOCALES.filter((l) => l !== ctx.settings.get("board.locale"));

  app.get("/admin", (c) => {
    const t = c.var.t;
    const s = ctx.settings.all();
    const others = otherLocales();
    return c.var.render(t("admin.title"), (
      <AdminShell c={c} on="/admin">
        <form method="post" action="/admin" class="settings">
          <Hidden c={c} />
          <SettingsSection title={t("admin.section_board")} desc={t("admin.section_board_desc")}>
            <div class="card">
              <label class="field"><span class="label">{t("admin.board_title")}</span><input class="input" name="board.title" value={s["board.title"]} required /></label>
              <label class="field"><span class="label">{t("admin.board_description")}</span><input class="input" name="board.description" value={s["board.description"]} /></label>
              <label class="field"><span class="label">{t("admin.locale")}</span>
                <select name="board.locale">{SUPPORTED_LOCALES.map((l) => <option value={l} selected={s["board.locale"] === l}>{LANG_NAMES[l] ?? l}</option>)}</select>
              </label>
              <label class="field"><span class="label">{t("admin.announcement")}</span><textarea name="board.announcement" rows={2}>{s["board.announcement"]}</textarea></label>
              <label class="field"><span class="label">{t("admin.footer_note")}</span><textarea name="board.footer_note" rows={2}>{s["board.footer_note"]}</textarea></label>
              {others.map((l) => (
                <details class="tr-box">
                  <summary>{t("admin.translation_in", { lang: LANG_NAMES[l] ?? l })}{LOCALIZED_SETTINGS.some((k) => ctx.settings.translation(k, l)) ? "" : ` · ${t("admin.translation_none")}`}</summary>
                  <label class="field"><span class="label">{t("admin.board_title")}</span><input class="input" name={`board.title.${l}`} value={ctx.settings.translation("board.title", l)} placeholder={s["board.title"]} lang={l} /></label>
                  <label class="field"><span class="label">{t("admin.board_description")}</span><input class="input" name={`board.description.${l}`} value={ctx.settings.translation("board.description", l)} placeholder={s["board.description"]} lang={l} /></label>
                  <label class="field"><span class="label">{t("admin.announcement")}</span><textarea name={`board.announcement.${l}`} rows={2} placeholder={s["board.announcement"]} lang={l}>{ctx.settings.translation("board.announcement", l)}</textarea></label>
                  <label class="field"><span class="label">{t("admin.footer_note")}</span><textarea name={`board.footer_note.${l}`} rows={2} placeholder={s["board.footer_note"]} lang={l}>{ctx.settings.translation("board.footer_note", l)}</textarea></label>
                </details>
              ))}
              {others.length > 0 && <p class="muted small">{t("admin.translations_hint")}</p>}
            </div>
          </SettingsSection>
          <SettingsSection title={t("admin.section_members")} desc={t("admin.section_members_desc")}>
            <div class="card">
              <label class="check"><input type="checkbox" name="registration.open" value="1" checked={s["registration.open"] === "1"} /> {t("admin.registration_open")}</label>
              <label class="check"><input type="checkbox" name="moderation.premoderate_posts" value="1" checked={s["moderation.premoderate_posts"] !== "0"} /> {t("admin.premoderate")}</label>
              <label class="field"><span class="label">{t("admin.notify_emails")}</span><input class="input" name="moderation.notify" value={s["moderation.notify"]} /></label>
              <label class="field"><span class="label">{t("admin.edit_window")}</span><input class="input num" name="posts.edit_window_minutes" type="number" min={0} value={s["posts.edit_window_minutes"]} /></label>
              <label class="check"><input type="checkbox" name="messages.enabled" value="1" checked={s["messages.enabled"] === "1"} /> {t("admin.messages_enabled")}</label>
              <label class="check"><input type="checkbox" name="signatures.enabled" value="1" checked={s["signatures.enabled"] === "1"} /> {t("admin.signatures_enabled")}</label>
              <label class="check"><input type="checkbox" name="avatars.enabled" value="1" checked={s["avatars.enabled"] === "1"} /> {t("admin.avatars_enabled")}</label>
            </div>
          </SettingsSection>
          <SettingsSection title={t("admin.section_spam")} desc={t("admin.section_spam_desc")}>
            <div class="card">
              <label class="check"><input type="checkbox" name="registration.pow" value="1" checked={s["registration.pow_bits"] !== "0"} /> {t("admin.pow")}</label>
              <label class="field"><span class="label">{t("admin.spam_score")}</span><input class="input num" name="spam.hold_score" type="number" min={0} max={100} value={s["spam.hold_score"]} /><span class="help">{t("admin.spam_score_help")}</span></label>
              <label class="field"><span class="label">{t("admin.allow_domains")}</span><textarea name="spam.allow_domains" rows={2} placeholder="example.com">{s["spam.allow_domains"]}</textarea><span class="help">{t("admin.allow_domains_help")}</span></label>
              <label class="field"><span class="label">{t("admin.blocked_domains")}</span><textarea name="registration.blocked_domains" rows={2} placeholder="example.com, example.org">{s["registration.blocked_domains"]}</textarea><span class="help">{t("admin.blocked_domains_help")}</span></label>
              <div class="card-foot"><button class="btn btn-primary">{t("admin.save")}</button></div>
            </div>
          </SettingsSection>
        </form>
      </AdminShell>
    ), { noindex: true, layout: "plain" });
  });

  app.post("/admin", async (c) => {
    const body = await c.req.parseBody();
    const text: SettingKey[] = ["board.title", "board.description", "board.announcement", "board.footer_note", "moderation.notify", "registration.blocked_domains", "spam.allow_domains"];
    for (const k of text) ctx.settings.set(k, str(body[k]).trim());
    for (const l of otherLocales()) for (const k of LOCALIZED_SETTINGS) if (`${k}.${l}` in body) ctx.settings.setTranslation(k, l, str(body[`${k}.${l}`]).trim());
    const loc = str(body["board.locale"]);
    if (SUPPORTED_LOCALES.includes(loc)) ctx.settings.set("board.locale", loc);
    ctx.settings.set("registration.open", str(body["registration.open"]) === "1" ? "1" : "0");
    ctx.settings.set("moderation.premoderate_posts", str(body["moderation.premoderate_posts"]) === "1" ? "1" : "0");
    for (const k of ["messages.enabled", "signatures.enabled", "avatars.enabled"] as const) ctx.settings.set(k, str(body[k]) === "1" ? "1" : "0");
    ctx.settings.set("posts.edit_window_minutes", String(clampInt(str(body["posts.edit_window_minutes"]), 0, 1e6, 0)));
    ctx.settings.set("spam.hold_score", String(clampInt(str(body["spam.hold_score"]), 0, 100, 50)));
    const powOn = str(body["registration.pow"]) === "1";
    if (powOn !== (ctx.settings.int("registration.pow_bits") > 0)) ctx.settings.set("registration.pow_bits", powOn ? SETTING_DEFAULTS["registration.pow_bits"] : "0");
    if (!ctx.settings.get("board.title")) ctx.settings.set("board.title", SETTING_DEFAULTS["board.title"]);
    return c.redirect("/admin?notice=profile.saved");
  });

  /** i18n.<locale>.name / i18n.<locale>.description fields of the forum and category forms */
  const textsFromForm = (b: Record<string, unknown>, table: "forums" | "categories"): Texts => {
    // translations into languages not offered in the form (e.g. the board's own) are kept
    const id = Number(str(b.id)) || 0;
    const out: Texts = id ? parseTexts(ctx.db.value<string>(`SELECT i18n FROM ${table} WHERE id = ?`, id)) : {};
    for (const l of otherLocales()) out[l] = { name: str(b[`i18n.${l}.name`]), description: str(b[`i18n.${l}.description`]) };
    return out;
  };

  // ------------------------------------------------------------------ forums
  app.get("/admin/forums", (c) => {
    const t = c.var.t;
    const cats = ctx.db.all<{ id: number; name: string; position: number; i18n: string }>("SELECT * FROM categories ORDER BY position, id");
    const forums = listForums(ctx, c.var.user);
    const groups = listGroups(ctx);
    const others = otherLocales();
    const forumTexts = new Map(ctx.db.all<{ id: number; i18n: string }>("SELECT id, i18n FROM forums").map((r) => [r.id, parseTexts(r.i18n)]));
    const TrBox = ({ texts, description }: { texts: Texts; description: boolean }) => others.length === 0 ? null : (
      <details class="tr-box">
        <summary>{t("admin.translations")}{` · ${others.filter((l) => texts[l]?.name).map((l) => l.toUpperCase()).join(" ") || t("admin.translation_none")}`}</summary>
        {others.map((l) => (
          <div class="tr-row">
            <span class="tr-lang" title={LANG_NAMES[l]}>{l.toUpperCase()}</span>
            <input name={`i18n.${l}.name`} value={texts[l]?.name ?? ""} placeholder={t("admin.name_in", { lang: LANG_NAMES[l] ?? l })} lang={l} />
            {description && <input name={`i18n.${l}.description`} value={texts[l]?.description ?? ""} placeholder={t("admin.description_in", { lang: LANG_NAMES[l] ?? l })} class="grow" lang={l} />}
          </div>
        ))}
      </details>
    );
    const CatSelect = ({ sel }: { sel: number | null }) => (
      <select name="category_id">
        <option value="">—</option>
        {cats.map((k) => <option value={String(k.id)} selected={k.id === sel}>{k.name}</option>)}
      </select>
    );
    const ParentSelect = ({ f }: { f: (typeof forums)[number] | null }) => (
      <select name="parent_id" title={t("admin.parent_forum")}>
        <option value="">{t("admin.no_parent")}</option>
        {forums.filter((x) => !f || x.id !== f.id).map((x) => <option value={String(x.id)} selected={x.id === f?.parent_id}>{"\u00a0\u00a0".repeat(x.depth) + x.name}</option>)}
      </select>
    );
    const Access = ({ f }: { f: (typeof forums)[number] | null }) => {
      const sel = new Set(f ? forumGroupIds(ctx, f.id) : []);
      const mods = f ? forumModerators(ctx, f.id).map((m) => m.username).join(", ") : "";
      return (
        <details class="tr-box">
          <summary>{t("admin.access")} · {t(`forum.access.${f?.access ?? "public"}`)}{mods ? ` · ${t("forum.moderators", { names: mods })}` : ""}</summary>
          <div class="access">
            {(["public", "members", "groups"] as ForumAccess[]).map((a) => (
              <label class="check-inline"><input type="radio" name="access" value={a} checked={(f?.access ?? "public") === a} /> {t(`forum.access.${a}`)}</label>
            ))}
          </div>
          {groups.length > 0 ? (
            <div class="access">
              <span class="small muted">{t("admin.groups")}:</span>
              {groups.map((g) => <label class="check-inline"><input type="checkbox" name="group" value={String(g.id)} checked={sel.has(g.id)} /> {g.name}</label>)}
            </div>
          ) : <p class="small muted">{t("admin.no_groups")} <a href="/admin/groups">{t("admin.groups")}</a></p>}
          <label class="field"><span class="small muted">{t("admin.forum_moderators")}</span><input name="moderators" value={mods} placeholder={t("admin.forum_moderators_hint")} /></label>
        </details>
      );
    };
    return c.var.render(t("admin.forums"), (
      <AdminShell c={c} on="/admin/forums">
        <section class="card">
          <h2 class="card-title">{t("admin.category")}</h2>
          {cats.map((k) => (
            <form method="post" action="/admin/categories" class="row-form">
              <Hidden c={c} /><input type="hidden" name="id" value={String(k.id)} />
              <input name="name" value={k.name} required /> <input name="position" type="number" value={String(k.position)} class="num" title={t("admin.position")} />
              <button class="btn btn-secondary btn-sm">{t("admin.save")}</button>
              <TrBox texts={parseTexts(k.i18n)} description={false} />
            </form>
          ))}
          <form method="post" action="/admin/categories" class="row-form">
            <Hidden c={c} />
            <input name="name" placeholder={t("admin.new_category")} required /> <input name="position" type="number" value="0" class="num" />
            <button class="btn btn-primary btn-sm">{t("admin.new_category")}</button>
          </form>
        </section>
        <section class="card">
          <h2 class="card-title">{t("admin.forums")}</h2>
          {[...forums, null].map((f) => (
            <form method="post" action="/admin/forums" class="forum-edit">
              <Hidden c={c} />
              {f && <input type="hidden" name="id" value={String(f.id)} />}
              <input name="name" value={f?.name ?? ""} placeholder={t("admin.new_forum")} required style={f?.depth ? `margin-left:${f.depth * 18}px` : undefined} />
              <CatSelect sel={f?.category_id ?? cats[0]?.id ?? null} />
              <ParentSelect f={f} />
              <input name="position" type="number" value={String(f?.position ?? 0)} class="num" title={t("admin.position")} />
              <input name="description" value={f?.description ?? ""} placeholder={t("admin.description")} class="grow" />
              <label class="small"><input type="checkbox" name="locked" value="1" checked={!!f?.locked} /> {t("admin.locked")}</label>
              <button class={`btn btn-sm ${f ? "btn-secondary" : "btn-primary"}`}>{f ? t("admin.save") : t("admin.new_forum")}</button>
              {f && f.num_topics === 0 && <button class="btn btn-ghost btn-sm danger-text" formaction={`/admin/forums/${f.id}/delete`}>{t("admin.delete")}</button>}
              <Access f={f} />
              {f && <TrBox texts={forumTexts.get(f.id) ?? {}} description />}
            </form>
          ))}
        </section>
      </AdminShell>
    ), { noindex: true, layout: "plain" });
  });

  app.post("/admin/categories", async (c) => {
    const b = await c.req.parseBody();
    saveCategory(ctx, c.var.user!, { id: Number(str(b.id)) || undefined, name: str(b.name), position: Number(str(b.position)) || 0, i18n: textsFromForm(b, "categories") });
    return c.redirect("/admin/forums?notice=profile.saved");
  });

  app.post("/admin/forums", async (c) => {
    const b = await c.req.parseBody({ all: true });
    const list = (v: unknown) => (Array.isArray(v) ? v : v ? [v] : []).map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0);
    const modNames = str(b.moderators).split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean);
    const moderatorIds: number[] = [];
    for (const n of modNames) {
      const u = getUserByName(ctx, n);
      if (!u) return c.redirect(`/admin/forums?error=user_not_found`);
      moderatorIds.push(u.id);
    }
    try {
      saveForum(ctx, c.var.user!, {
        id: Number(str(b.id)) || undefined, categoryId: Number(str(b.category_id)) || null, parentId: Number(str(b.parent_id)) || null, name: str(b.name),
        description: str(b.description), position: Number(str(b.position)) || 0, locked: str(b.locked) === "1", i18n: textsFromForm(b, "forums"),
        access: (str(b.access) || "public") as ForumAccess, groupIds: list(b.group), moderatorIds,
      });
    } catch (e) {
      if (e instanceof ForumError) return c.redirect(`/admin/forums?error=${e.message}`);
      throw e;
    }
    return c.redirect("/admin/forums?notice=profile.saved");
  });

  app.post("/admin/forums/:id/delete", (c) => {
    try {
      deleteForum(ctx, c.var.user!, Number(c.req.param("id")));
    } catch (e) {
      if (e instanceof ForumError) return c.redirect(`/admin/forums?error=${e.message}`);
      throw e;
    }
    return c.redirect("/admin/forums?notice=profile.saved");
  });

  // ------------------------------------------------------------------ groups
  app.get("/admin/groups", (c) => {
    const t = c.var.t;
    const groups = listGroups(ctx);
    return c.var.render(t("admin.groups"), (
      <AdminShell c={c} on="/admin/groups">
        <p class="muted">{t("admin.groups_sub")}</p>
        <section class="card">
          <ul class="group-list">
            {groups.map((g) => (
              <li>
                <a href={`/admin/groups/${g.id}`}><strong>{g.name}</strong></a>
                <span class="muted small">{g.description}</span>
                <span class="chip">{t("admin.group_members_n", { n: g.members })}</span>
              </li>
            ))}
          </ul>
          <form method="post" action="/admin/groups" class="row-form">
            <Hidden c={c} />
            <input name="name" placeholder={t("admin.new_group")} required maxlength={60} />
            <input name="description" placeholder={t("admin.description")} class="grow" />
            <button class="btn btn-primary btn-sm">{t("admin.new_group")}</button>
          </form>
        </section>
      </AdminShell>
    ), { noindex: true, layout: "plain" });
  });

  app.post("/admin/groups", async (c) => {
    const b = await c.req.parseBody();
    try {
      const id = saveGroup(ctx, c.var.user!, { id: Number(str(b.id)) || undefined, name: str(b.name), description: str(b.description) });
      return c.redirect(`/admin/groups/${id}?notice=profile.saved`);
    } catch (e) {
      if (e instanceof ForumError) return c.redirect(`/admin/groups?error=${e.message}`);
      throw e;
    }
  });

  app.get("/admin/groups/:id", (c) => {
    const t = c.var.t;
    const g = getGroup(ctx, Number(c.req.param("id")));
    const members = groupMembers(ctx, g.id);
    const forums = ctx.db.all<{ id: number; name: string }>("SELECT f.id, f.name FROM forums f JOIN forum_groups fg ON fg.forum_id = f.id WHERE fg.group_id = ? ORDER BY f.name", g.id);
    return c.var.render(g.name, (
      <AdminShell c={c} on="/admin/groups" title={<h1 class="admin-h1">{g.name}</h1>}>
        <form method="post" action="/admin/groups" class="card row-form">
          <Hidden c={c} /><input type="hidden" name="id" value={String(g.id)} />
          <input name="name" value={g.name} required maxlength={60} />
          <input name="description" value={g.description} placeholder={t("admin.description")} class="grow" />
          <button class="btn btn-secondary btn-sm">{t("admin.save")}</button>
        </form>
        <section class="card">
          <h2 class="card-title">{t("admin.group_forums")}</h2>
          {forums.length ? <p>{forums.map((f, i) => <>{i > 0 && ", "}{f.name}</>)}</p> : <p class="muted">{t("admin.group_no_forums")}</p>}
        </section>
        <section class="card">
          <h2 class="card-title">{t("admin.group_members_n", { n: members.length })}</h2>
          <form method="post" action={`/admin/groups/${g.id}/members`} class="row-form">
            <Hidden c={c} />
            <input name="add" placeholder={t("admin.group_add_hint")} class="grow" />
            <button class="btn btn-primary btn-sm">{t("admin.group_add")}</button>
          </form>
          <ul class="group-list">
            {members.map((m) => (
              <li>
                <a href={`/admin/users/${m.id}`}>{m.username}</a>
                {m.status !== "active" && <span class="chip">{t(`admin.status.${m.status}`)}</span>}
                <form method="post" action={`/admin/groups/${g.id}/members`}>
                  <Hidden c={c} /><input type="hidden" name="remove" value={String(m.id)} />
                  <button class="btn btn-ghost btn-sm">{t("editor.remove")}</button>
                </form>
              </li>
            ))}
          </ul>
        </section>
        <form method="post" action={`/admin/groups/${g.id}/delete`} class="card js-confirm" data-confirm={t("admin.group_delete_confirm")}>
          <Hidden c={c} /><button class="btn btn-danger">{t("admin.group_delete")}</button>
        </form>
      </AdminShell>
    ), { noindex: true, layout: "plain" });
  });

  app.post("/admin/groups/:id/members", async (c) => {
    const g = getGroup(ctx, Number(c.req.param("id")));
    const b = await c.req.parseBody();
    if (str(b.remove)) setGroupMember(ctx, c.var.user!, g.id, Number(str(b.remove)), false);
    for (const n of str(b.add).split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean)) {
      const u = getUserByName(ctx, n);
      if (!u) return c.redirect(`/admin/groups/${g.id}?error=user_not_found`);
      setGroupMember(ctx, c.var.user!, g.id, u.id, true);
    }
    return c.redirect(`/admin/groups/${g.id}?notice=profile.saved`);
  });

  app.post("/admin/groups/:id/delete", (c) => {
    deleteGroup(ctx, c.var.user!, Number(c.req.param("id")));
    return c.redirect("/admin/groups?notice=profile.saved");
  });

  // ------------------------------------------------------------------ users
  app.get("/admin/users", (c) => {
    const t = c.var.t;
    const q = (c.req.query("q") ?? "").trim();
    const role = (["admin", "moderator", "member"] as Role[]).find((r) => r === c.req.query("role"));
    const status = (["active", "pending", "banned", "deleted"] as User["status"][]).find((s) => s === c.req.query("status"));
    const page = clampInt(c.req.query("page"), 1, 10000, 1);
    const per = 50;
    const { total, rows } = listUsers(ctx, { q: q || undefined, role, status, limit: per, offset: (page - 1) * per });
    return c.var.render(t("admin.users"), (
      <AdminShell c={c} on="/admin/users">
        <form method="get" class="row-form card">
          <input name="q" value={q} placeholder={t("admin.search_users")} />
          <select name="role"><option value="">{t("admin.role")}</option>{["admin", "moderator", "member"].map((r) => <option value={r} selected={r === role}>{t(`profile.role.${r}`)}</option>)}</select>
          <select name="status"><option value="">{t("admin.status")}</option>{["active", "pending", "banned", "deleted"].map((s) => <option value={s} selected={s === status}>{t(`admin.status.${s}`)}</option>)}</select>
          <button class="btn btn-primary btn-sm">{t("search.button")}</button>
        </form>
        <div class="table-wrap">
          <table class="grid">
            <thead><tr><th>#</th><th>{t("auth.username")}</th><th>{t("auth.email")}</th><th>{t("admin.role")}</th><th>{t("admin.status")}</th><th>{t("index.posts")}</th><th>{t("admin.mcp_scopes")}</th><th></th></tr></thead>
            <tbody>
              {rows.map((u) => (
                <tr>
                  <td>{u.id}</td>
                  <td><a href={userPath(u)}>{u.username}</a>{u.is_staff ? " ★" : ""}</td>
                  <td class="small">{u.email}</td>
                  <td>{t(`profile.role.${u.role}`)}</td>
                  <td>{t(`admin.status.${u.status}`)}</td>
                  <td>{u.num_posts}</td>
                  <td class="small">{u.mcp_scopes}</td>
                  <td><a href={`/admin/users/${u.id}`}>{t("topic.edit")}</a></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Pager c={c} page={page} pages={Math.max(1, Math.ceil(total / per))} href={(p) => `/admin/users?${new URLSearchParams({ q, ...(role ? { role } : {}), ...(status ? { status } : {}), page: String(p) })}`} />
      </AdminShell>
    ), { noindex: true, layout: "plain" });
  });

  app.get("/admin/users/:id", (c) => {
    const t = c.var.t;
    const u = getUser(ctx, Number(c.req.param("id")));
    if (!u) throw new ForumError("not_found", "user_not_found");
    const admin = isAdmin(c.var.user);
    const scopes = new Set(u.mcp_scopes.split(" "));
    const memberOf = new Set(userGroups(ctx, u.id).map((g) => g.id));
    const allGroups = admin ? listGroups(ctx) : [];
    const modOf = ctx.db.all<{ id: number; name: string }>("SELECT f.id, f.name FROM forums f JOIN forum_moderators m ON m.forum_id = f.id WHERE m.user_id = ? ORDER BY f.name", u.id);
    const audit = ctx.db.all<any>("SELECT * FROM audit_log WHERE user_id = ? ORDER BY id DESC LIMIT 30", u.id);
    return c.var.render(u.username, (
      <AdminShell c={c} on="/admin/users" title={<div class="admin-user-head"><Avatar name={u.username} size={48} /><div><h1 class="admin-h1"><a href={userPath(u)}>{u.username}</a></h1></div></div>}>
        <p class="muted">#{u.id} · {u.email} {u.email_verified ? "✓" : ""} · <Time c={c} ts={u.created_at} relative={false} /> · {u.imported_from ? `import: ${u.imported_from}` : ""}</p>
        <form method="post" class="card">
          <Hidden c={c} />
          {admin && (
            <label class="field"><span>{t("admin.role")}</span>
              <select name="role">{["member", "moderator", "admin"].map((r) => <option value={r} selected={u.role === r}>{t(`profile.role.${r}`)}</option>)}</select>
            </label>
          )}
          <label class="field"><span>{t("admin.status")}</span>
            <select name="status">{["active", "pending", "banned", "deleted"].map((s) => <option value={s} selected={u.status === s}>{t(`admin.status.${s}`)}</option>)}</select>
          </label>
          <label class="field"><span>{t("admin.user_title")}</span><input name="title" value={u.title ?? ""} maxlength={50} /></label>
          {admin && <label class="check"><input type="checkbox" name="is_staff" value="1" checked={!!u.is_staff} /> {t("admin.staff")}</label>}
          <label class="check"><input type="checkbox" name="trusted" value="1" checked={!!u.trusted} /> {t("admin.trusted")}</label>
          {admin && (
            <fieldset class="field">
              <legend>{t("admin.mcp_scopes")}</legend>
              {MCP_SCOPES.map((s) => <label class="check"><input type="checkbox" name="mcp_scope" value={s} checked={scopes.has(s)} /> {s} <span class="muted small">— {t(`oauth.scope.${s}`)}</span></label>)}
            </fieldset>
          )}
          {admin && allGroups.length > 0 && (
            <fieldset class="field">
              <legend>{t("admin.groups")}</legend>
              <input type="hidden" name="groups_shown" value="1" />
              {allGroups.map((g) => <label class="check"><input type="checkbox" name="group" value={String(g.id)} checked={memberOf.has(g.id)} /> {g.name}</label>)}
            </fieldset>
          )}
          {modOf.length > 0 && <p class="small muted">{t("forum.moderators", { names: "" })}{modOf.map((f) => f.name).join(", ")}</p>}
          <label class="field"><span>{t("admin.note")}</span><textarea name="admin_note" rows={2}>{u.admin_note ?? ""}</textarea></label>
          <div class="actions"><button class="btn btn-primary">{t("admin.save")}</button></div>
        </form>
        {u.status !== "banned" && u.id !== c.var.user!.id && (
          <form method="post" action={`/admin/users/${u.id}/purge`} class="card js-confirm" data-confirm={t("admin.ban_purge_confirm")}>
            <Hidden c={c} />
            <button class="btn btn-danger">{t("admin.ban_purge")}</button>
          </form>
        )}
        {audit.length > 0 && (
          <section class="card">
            <h2 class="card-title">{t("admin.audit")}</h2>
            <AuditTable c={c} rows={audit} />
          </section>
        )}
      </AdminShell>
    ), { noindex: true, layout: "plain" });
  });

  app.post("/admin/users/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const b = await c.req.parseBody({ all: true });
    const admin = isAdmin(c.var.user);
    const scopes = (Array.isArray(b.mcp_scope) ? b.mcp_scope : b.mcp_scope ? [b.mcp_scope] : []).map(String);
    try {
      adminUpdateUser(ctx, c.var.user!, "web", id, {
        ...(admin ? { role: str(b.role) as Role, is_staff: str(b.is_staff) === "1", mcp_scopes: scopes } : {}),
        status: str(b.status) as User["status"],
        title: str(b.title),
        trusted: str(b.trusted) === "1",
        admin_note: str(b.admin_note) || null,
      });
      if (admin && str(b.groups_shown) === "1") {
        const want = new Set((Array.isArray(b.group) ? b.group : b.group ? [b.group] : []).map(Number));
        for (const g of listGroups(ctx)) setGroupMember(ctx, c.var.user!, g.id, id, want.has(g.id));
      }
    } catch (e) {
      if (e instanceof ForumError) return c.redirect(`/admin/users/${id}?error=${e.message}`);
      throw e;
    }
    return c.redirect(`/admin/users/${id}?notice=profile.saved`);
  });

  app.post("/admin/users/:id/purge", (c) => {
    const id = Number(c.req.param("id"));
    banUserAndPurge(ctx, c.var.user!, "web", id, "spam");
    return c.redirect(`/admin/users/${id}?notice=profile.saved`);
  });

  // ------------------------------------------------------------------ audit log
  app.get("/admin/audit", (c) => {
    const t = c.var.t;
    const via = (["web", "mcp", "cli"] as const).find((v) => v === c.req.query("via"));
    const before = clampInt(c.req.query("before"), 0, 1e12, 0) || undefined;
    const rows = listAudit(ctx, { via, before, limit: 100 }) as any[];
    return c.var.render(t("admin.audit"), (
      <AdminShell c={c} on="/admin/audit">
        <p class="small">
          <a href="/admin/audit">all</a> · <a href="/admin/audit?via=mcp">mcp</a> · <a href="/admin/audit?via=web">web</a> · <a href="/admin/audit?via=cli">cli</a>
        </p>
        <AuditTable c={c} rows={rows} />
        {rows.length === 100 && <p><a href={`/admin/audit?${new URLSearchParams({ ...(via ? { via } : {}), before: String(rows[rows.length - 1].id) })}`}>{t("page.next")} →</a></p>}
      </AdminShell>
    ), { noindex: true, layout: "plain" });
  });

  // ------------------------------------------------------------------ spam review
  app.get("/admin/spam", (c) => {
    const t = c.var.t;
    const all = c.req.query("all") === "1";
    const rows = ctx.db.all<any>(
      `SELECT s.*, u.username, u.email, u.num_posts, u.created_at AS user_created,
              p.author_name, p.body, p.topic_id, p.created_at AS post_created, p.status AS post_status, t.subject
         FROM spam_candidates s
         LEFT JOIN users u ON s.kind = 'user' AND u.id = s.target_id
         LEFT JOIN posts p ON s.kind = 'post' AND p.id = s.target_id
         LEFT JOIN topics t ON t.id = p.topic_id
        ${all ? "" : "WHERE s.decision IS NULL"}
        ORDER BY s.score DESC, s.kind, s.target_id LIMIT 500`,
    );
    const counts = ctx.db.get<{ open: number; spam: number; ham: number }>(
      "SELECT SUM(decision IS NULL) AS open, SUM(decision = 'spam') AS spam, SUM(decision = 'ham') AS ham FROM spam_candidates",
    )!;
    return c.var.render(t("admin.spam"), (
      <AdminShell c={c} on="/admin/spam">
        <p>{t("spam.intro")}</p>
        <p class="small">
          <a href="/admin/spam" class={all ? "" : "on"}>{t("spam.filter_open")} ({counts.open ?? 0})</a> ·{" "}
          <a href="/admin/spam?all=1" class={all ? "on" : ""}>{t("spam.filter_all")}</a> · spam: {counts.spam ?? 0} · ok: {counts.ham ?? 0}
        </p>
        {rows.length === 0 && <p class="empty">{t("spam.none")}</p>}
        <div class="table-wrap">
          <table class="grid spam">
            <thead><tr><th>{t("spam.score")}</th><th></th><th>{t("spam.reasons")}</th><th></th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr class={r.decision ? `decided ${r.decision}` : ""}>
                  <td><strong>{r.score}</strong></td>
                  <td class="spam-what">
                    {r.kind === "user" ? (
                      <><a href={`/admin/users/${r.target_id}`}>{r.username ?? `#${r.target_id}`}</a> <span class="muted small">{r.email} · {t("profile.posts", { n: r.num_posts })}</span></>
                    ) : (
                      <>
                        <a href={postPath(r.target_id)}>{r.subject ?? `#${r.target_id}`}</a> <span class="muted small">— {r.author_name}</span>
                        <div class="snippet small">{String(r.body ?? "").slice(0, 240)}</div>
                      </>
                    )}
                  </td>
                  <td class="small">{(JSON.parse(r.reasons) as string[]).join("; ")}</td>
                  <td class="nowrap">
                    <form method="post" action="/admin/spam/decide" class="inline">
                      <Hidden c={c} />
                      <input type="hidden" name="kind" value={r.kind} /><input type="hidden" name="id" value={String(r.target_id)} />
                      <button class={`btn btn-sm ${r.decision === "spam" ? "btn-danger" : "btn-secondary danger-text"}`} name="decision" value="spam">{t("spam.mark_spam")}</button>
                      <button class={`btn btn-sm ${r.decision === "ham" ? "btn-primary" : "btn-secondary"}`} name="decision" value="ham">{t("spam.mark_ham")}</button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {(counts.spam ?? 0) > 0 && (
          <form method="post" action="/admin/spam/apply" class="card js-confirm" data-confirm={t("spam.apply") + "?"}>
            <Hidden c={c} />
            <button class="btn btn-danger">{t("spam.apply")} ({counts.spam})</button>
          </form>
        )}
      </AdminShell>
    ), { noindex: true, layout: "plain" });
  });

  app.post("/admin/spam/decide", async (c) => {
    const b = await c.req.parseBody();
    const decision = str(b.decision) === "spam" ? "spam" : "ham";
    ctx.db.run(
      "UPDATE spam_candidates SET decision = ?, decided_at = ?, decided_by = ? WHERE kind = ? AND target_id = ?",
      decision, now(), c.var.user!.username, str(b.kind), Number(str(b.id)),
    );
    return c.redirect("/admin/spam");
  });

  app.post("/admin/spam/apply", (c) => {
    const r = applySpamDecisions(ctx.db, c.var.user!.username);
    return c.redirect(`/admin/spam?all=1&notice=spam.applied&users=${r.users}&posts=${r.posts}`);
  });

  return app;
}

function AuditTable({ c, rows }: { c: C; rows: any[] }) {
  const t = c.var.t;
  return (
    <div class="table-wrap">
      <table class="grid">
        <thead><tr><th>{t("admin.when")}</th><th>{t("admin.who")}</th><th></th><th>{t("admin.action")}</th><th>{t("admin.target")}</th><th></th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr>
              <td class="nowrap small"><Time c={c} ts={r.at} relative={false} /></td>
              <td>{r.actor}</td>
              <td><span class={`tag ${r.via}`}>{r.via}</span></td>
              <td>{r.action}</td>
              <td class="small">{r.target}</td>
              <td class="small muted">{r.detail && String(r.detail).slice(0, 160)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

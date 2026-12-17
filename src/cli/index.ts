/**
 * mcpbb command line.
 *
 *   mcpbb serve
 *   mcpbb import <source> [--prefix punbb_] [--skip-inactive-days 365]
 *                [--exclude decisions.json] [--replace] [--no-audit] [--allow-domains a.com,b.org]
 *                [--board-dir /var/www/oldforum]   avatars, and phpBB attachments (or --attachments <files dir>)
 *                source: a mysqldump or pg_dump file (.sql / .sql.gz), an SQLite database file,
 *                mysql://user:pass@host/db or postgres://user:pass@host/db
 *                PunBB 1.2–1.4, FluxBB 1.4–1.5 or phpBB 3.0–3.3, detected from the tables
 *   mcpbb spam-audit                    score users and posts, fill the review list (/admin/spam)
 *   mcpbb spam-export <file.json>       save the spam decisions (to re-apply on a fresh import)
 *   mcpbb spam-apply                    delete everything marked as spam
 *   mcpbb user <name> [--role admin|moderator|member] [--staff on|off] [--mcp "forum.read forum.write"]
 *                     [--password <pw>] [--title <text>] [--trusted on|off]
 *                     [--sso microsoft:<login>[,<login>…]]  sign-in a member's work account in advance
 *                     (honoured only for trusted tenants, see MICROSOFT_TRUSTED_TENANTS)
 *   mcpbb create-admin <name> <email> <password>
 *   mcpbb reset-link <name>              print a one-time password reset link (valid 2 hours)
 *   mcpbb set <setting.key> <value>     e.g. mcpbb set board.title "My forum"; translations of board
 *                                       texts as <key>.<locale>: mcpbb set board.title.cs "Moje fórum"
 *   mcpbb translate forum|category <id> <locale> --name <text> [--description <text>]
 *                                       forum or category name in another interface language ("" removes)
 *   mcpbb reindex                       rebuild counters and the search index
 *   mcpbb backup <file.db>              consistent copy of the database (VACUUM INTO), safe while serving
 *   mcpbb mail-test <address>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { loadConfig } from "../config.js";
import { createContext, startServer } from "../main.js";
import { refreshForum, refreshTopic, refreshUser, indexPost } from "../forum/content.js";
import { createUser, getUserByName, MCP_SCOPES, setPassword } from "../forum/users.js";
import { LOCALIZED_SETTINGS, SETTING_DEFAULTS, type LocalizedSetting, type SettingKey } from "../lib/settings.js";
import { SUPPORTED_LOCALES } from "../lib/i18n.js";
import { cleanTexts, parseTexts } from "../forum/l10n.js";
import { applySpamDecisions, exportDecisions, spamAudit } from "../lib/spam.js";
import { importForum } from "./import/index.js";

function parseArgs(argv: string[]) {
  const pos: string[] = [];
  const opts: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "1";
      opts[k] = v;
    } else pos.push(a);
  }
  return { pos, opts };
}

const onOff = (v: string | undefined) => (v === undefined ? undefined : /^(1|on|yes|true)$/i.test(v));

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, opts } = parseArgs(rest);
  switch (cmd) {
    case undefined:
    case "serve":
      startServer(loadConfig());
      return;

    case "import": {
      if (!pos[0]) throw new Error("usage: mcpbb import <dump.sql[.gz] | forum.sqlite | mysql://… | postgres://…>");
      const ctx = createContext();
      const exclude = opts.exclude ? JSON.parse(readFileSync(opts.exclude, "utf8")) : undefined;
      const report = await importForum(ctx.db, {
        source: pos[0],
        prefix: opts.prefix,
        skipInactiveDays: opts["skip-inactive-days"] ? Number(opts["skip-inactive-days"]) : undefined,
        exclude,
        replace: opts.replace === "1",
        audit: opts["no-audit"] !== "1",
        allowDomains: [new URL(ctx.config.publicUrl).hostname, ...(opts["allow-domains"] ?? "").split(",").filter(Boolean)],
        attachmentsDir: opts.attachments,
        boardDir: opts["board-dir"],
        uploadsDir: ctx.config.uploadsDir,
        uploadTypes: ctx.config.uploads.types,
        log: (m: string) => console.log(m),
      });
      ctx.settings.invalidate();
      const { userSignals, ...summary } = report as any;
      console.log(JSON.stringify(summary, null, 2));
      const open = ctx.db.get<{ u: number; p: number }>("SELECT SUM(kind = 'user') AS u, SUM(kind = 'post') AS p FROM spam_candidates WHERE decision IS NULL");
      console.log(`spam audit: ${open?.u ?? 0} users and ${open?.p ?? 0} posts to review at ${ctx.config.publicUrl}/admin/spam`);
      ctx.db.close();
      return;
    }

    case "spam-audit": {
      const ctx = createContext();
      const r = spamAudit(ctx.db);
      console.log(`spam audit: ${r.users} users and ${r.posts} posts to review at ${ctx.config.publicUrl}/admin/spam`);
      return;
    }

    case "spam-export": {
      if (!pos[0]) throw new Error("usage: mcpbb spam-export <file.json>");
      const ctx = createContext();
      const d = exportDecisions(ctx.db);
      writeFileSync(pos[0], JSON.stringify(d, null, 2));
      console.log(`saved ${d.users.length} users and ${d.posts.length} posts marked as spam to ${pos[0]}`);
      return;
    }

    case "spam-apply": {
      const ctx = createContext();
      const r = applySpamDecisions(ctx.db, "cli");
      console.log(`removed ${r.users} users and ${r.posts} posts`);
      return;
    }

    case "create-admin": {
      const [name, email, password] = pos;
      if (!name || !email || !password) throw new Error("usage: mcpbb create-admin <name> <email> <password>");
      const ctx = createContext();
      const u = createUser(ctx, { username: name, email, password, emailVerified: true, role: "admin" });
      ctx.db.run("UPDATE users SET role = 'admin', trusted = 1, status = 'active' WHERE id = ?", u.id);
      console.log(`admin ${u.username} (#${u.id}) created`);
      return;
    }

    case "user": {
      const ctx = createContext();
      const u = pos[0] ? getUserByName(ctx, pos[0]) : undefined;
      if (!u) throw new Error(`user not found: ${pos[0] ?? ""}`);
      if (opts.role) {
        if (!["admin", "moderator", "member"].includes(opts.role)) throw new Error("role must be admin, moderator or member");
        ctx.db.run("UPDATE users SET role = ? WHERE id = ?", opts.role, u.id);
      }
      if (onOff(opts.staff) !== undefined) ctx.db.run("UPDATE users SET is_staff = ? WHERE id = ?", onOff(opts.staff) ? 1 : 0, u.id);
      if (onOff(opts.trusted) !== undefined) ctx.db.run("UPDATE users SET trusted = ? WHERE id = ?", onOff(opts.trusted) ? 1 : 0, u.id);
      if (opts.title !== undefined) ctx.db.run("UPDATE users SET title = ? WHERE id = ?", opts.title === "1" ? null : opts.title, u.id);
      if (opts.mcp !== undefined) {
        const scopes = opts.mcp === "1" ? [] : opts.mcp.split(/[\s,]+/).filter((s) => (MCP_SCOPES as readonly string[]).includes(s));
        ctx.db.run("UPDATE users SET mcp_scopes = ? WHERE id = ?", scopes.join(" "), u.id);
      }
      if (opts.status) ctx.db.run("UPDATE users SET status = ? WHERE id = ?", opts.status, u.id);
      if (opts.password) setPassword(ctx, u.id, opts.password);
      if (opts.sso !== undefined) {
        const m = opts.sso.match(/^(google|microsoft|apple):(.+)$/);
        if (!m) throw new Error("--sso expects provider:login, e.g. microsoft:jane@example.onmicrosoft.com");
        for (const login of m[2].split(",").map((s) => s.trim().toLowerCase()).filter((s) => s.includes("@"))) {
          ctx.db.run("INSERT OR REPLACE INTO user_identities (provider, subject, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)",
            m[1], `login:${login}`, u.id, login, Math.floor(Date.now() / 1000));
        }
        const rows = ctx.db.all<{ provider: string; subject: string }>("SELECT provider, subject FROM user_identities WHERE user_id = ?", u.id);
        console.log(`sign-in methods: ${rows.map((r) => `${r.provider}:${r.subject.startsWith("login:") ? r.subject.slice(6) + " (until the first sign-in)" : "linked"}`).join(", ")}`);
      }
      ctx.db.run(
        "INSERT INTO audit_log (at, user_id, actor, via, action, target, detail) VALUES (?, NULL, 'cli', 'cli', 'user.update', ?, ?)",
        Math.floor(Date.now() / 1000), `user:${u.id}`, JSON.stringify({ ...opts, password: opts.password ? "***" : undefined }),
      );
      const after = getUserByName(ctx, u.username)!;
      console.log(`${after.username} (#${after.id}): role=${after.role} status=${after.status} staff=${after.is_staff} trusted=${after.trusted} mcp="${after.mcp_scopes}"`);
      return;
    }

    case "reset-link": {
      const ctx = createContext();
      const u = pos[0] ? getUserByName(ctx, pos[0]) : undefined;
      if (!u) throw new Error(`user not found: ${pos[0] ?? ""}`);
      const { issueToken } = await import("../web/security.js");
      console.log(`${ctx.config.publicUrl}/reset?token=${issueToken(ctx, "reset", u.id, 2 * 3600)}`);
      return;
    }

    case "set": {
      const [key, ...value] = pos;
      const tr = key?.match(/^(.+)\.([a-z]{2})$/);
      if (tr && (LOCALIZED_SETTINGS as readonly string[]).includes(tr[1]) && SUPPORTED_LOCALES.includes(tr[2])) {
        const ctx = createContext();
        ctx.settings.setTranslation(tr[1] as LocalizedSetting, tr[2], value.join(" ").trim());
        console.log(`${key} = ${ctx.settings.translation(tr[1] as LocalizedSetting, tr[2])}`);
        return;
      }
      if (!key || !(key in SETTING_DEFAULTS)) throw new Error(`unknown setting; one of: ${Object.keys(SETTING_DEFAULTS).join(", ")}`);
      const ctx = createContext();
      ctx.settings.set(key as SettingKey, value.join(" "));
      console.log(`${key} = ${ctx.settings.get(key as SettingKey)}`);
      return;
    }

    case "translate": {
      const [kind, idArg, locale] = pos;
      const table = kind === "forum" ? "forums" : kind === "category" ? "categories" : null;
      if (!table || !idArg || !locale || !SUPPORTED_LOCALES.includes(locale) || opts.name === undefined) {
        throw new Error(`usage: mcpbb translate forum|category <id> <${SUPPORTED_LOCALES.join("|")}> --name <text> [--description <text>]`);
      }
      const ctx = createContext();
      const row = ctx.db.get<{ id: number; i18n: string }>(`SELECT id, i18n FROM ${table} WHERE id = ?`, Number(idArg));
      if (!row) throw new Error(`no ${kind} ${idArg}`);
      const texts = parseTexts(row.i18n);
      texts[locale] = { name: opts.name === "1" ? "" : opts.name, description: opts.description ?? texts[locale]?.description ?? "" };
      ctx.db.run(`UPDATE ${table} SET i18n = ? WHERE id = ?`, JSON.stringify(cleanTexts(texts)), row.id);
      console.log(`${kind} ${row.id} [${locale}]`, JSON.stringify(cleanTexts(texts)[locale] ?? {}));
      return;
    }

    case "reindex": {
      const ctx = createContext();
      ctx.db.tx(() => {
        ctx.db.exec("DELETE FROM posts_fts");
        for (const r of ctx.db.all<{ id: number }>("SELECT id FROM topics")) refreshTopic(ctx, r.id);
        for (const r of ctx.db.all<{ id: number }>("SELECT id FROM forums")) refreshForum(ctx, r.id);
        for (const r of ctx.db.all<{ id: number }>("SELECT id FROM users")) refreshUser(ctx, r.id);
        for (const r of ctx.db.all<{ id: number }>("SELECT id FROM posts WHERE status = 'visible'")) indexPost(ctx, r.id);
      });
      console.log("counters and search index rebuilt");
      return;
    }

    case "backup": {
      if (!pos[0]) throw new Error("usage: mcpbb backup <file.db>");
      const ctx = createContext();
      const target = pos[0].replace(/'/g, "''");
      ctx.db.exec(`VACUUM INTO '${target}'`);
      console.log(`database copied to ${pos[0]}`);
      return;
    }

    case "mail-test": {
      if (!pos[0]) throw new Error("usage: mcpbb mail-test <address>");
      const ctx = createContext();
      ctx.mail.enqueue({ to: pos[0], subject: `${ctx.settings.get("board.title")}: test`, text: "This is a test message from mcpBB." });
      const n = await ctx.mail.flush();
      const err = ctx.db.value<string>("SELECT error FROM mail_outbox ORDER BY id DESC LIMIT 1");
      console.log(n ? "sent" : `not sent: ${err ?? "unknown error"}`);
      return;
    }

    default:
      console.error(`unknown command: ${cmd}\n`);
      console.error(readFileSync(new URL(import.meta.url), "utf8").split("*/")[0].replace(/^\/\*\*?/, "").replace(/^ \* ?/gm, ""));
      process.exit(2);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

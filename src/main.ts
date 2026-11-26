import { serve } from "@hono/node-server";
import { loadConfig, type Config } from "./config.js";
import { openDb, now } from "./db/index.js";
import { purgeOrphanUploads } from "./forum/attachments.js";
import type { Ctx } from "./forum/types.js";
import { Mailer } from "./lib/mail.js";
import { configureMarkdown } from "./lib/markdown.js";
import { Settings } from "./lib/settings.js";
import { createApp } from "./web/app.js";

export function createContext(config: Config = loadConfig()): Ctx {
  const db = openDb(config.dbPath);
  const settings = new Settings(db);
  const mail = new Mailer(db, config, () => settings.get("board.title"));
  configureMarkdown(config.publicUrl);
  return { db, config, settings, mail };
}

function maintenance(ctx: Ctx): void {
  const t = now();
  ctx.db.run("DELETE FROM sessions WHERE expires_at < ?", t);
  ctx.db.run("DELETE FROM tokens WHERE expires_at < ?", t);
  ctx.db.run("DELETE FROM oauth_codes WHERE expires_at < ?", t);
  ctx.db.run("DELETE FROM oauth_tokens WHERE expires_at < ?", t - 86400);
  // registrations never confirmed within 3 days
  ctx.db.run("DELETE FROM users WHERE status = 'pending' AND num_posts = 0 AND created_at < ? AND NOT EXISTS (SELECT 1 FROM posts WHERE posts.user_id = users.id)", t - 3 * 86400);
  purgeOrphanUploads(ctx);
  ctx.db.exec("PRAGMA optimize");
}

export function startServer(config: Config = loadConfig()) {
  const ctx = createContext(config);
  const app = createApp(ctx);
  ctx.mail.start();
  maintenance(ctx);
  const timer = setInterval(() => maintenance(ctx), 3600_000);
  timer.unref();
  const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
    console.log(`mcpBB listening on http://${info.address}:${info.port} (public URL ${config.publicUrl}, data ${config.dataDir})`);
    if (config.mail.mode !== "send") console.log(`mail mode: ${config.mail.mode}${config.mail.redirectTo ? ` → ${config.mail.redirectTo}` : ""}`);
  });
  const stop = () => {
    ctx.mail.stop();
    server.close(() => {
      ctx.db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  return { ctx, app, server };
}

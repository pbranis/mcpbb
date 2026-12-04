/**
 * Runtime configuration from environment variables (and an optional .env file).
 * Board-level options that admins change at runtime live in the settings table
 * instead (see lib/settings.ts).
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";

export interface Config {
  dataDir: string;
  dbPath: string;
  uploadsDir: string;
  publicUrl: string;
  host: string;
  port: number;
  secret: string;
  /** number of reverse proxies in front of the app (0 = use the socket address) */
  trustProxy: number;
  noindex: boolean;
  themeDir: string | null;
  mail: {
    mode: "send" | "log" | "redirect";
    redirectTo: string | null;
    from: string;
    smtp: { host: string; port: number; secure: boolean; user: string; pass: string } | null;
  };
  uploads: { maxBytes: number; types: string[] };
  providers: {
    google: { clientId: string; clientSecret: string } | null;
    microsoft: { clientId: string; clientSecret: string; tenant: string; label: string; trustedTenants: string[] } | null;
    /** Sign in with Apple: Services ID, Team ID, key ID and the .p8 private key (PEM) that signs the client secret */
    apple: { clientId: string; teamId: string; keyId: string; privateKey: string } | null;
  };
}

/** Minimal .env reader: KEY=value lines, optional quotes, # comments. Existing env wins. */
export function loadDotenv(path: string): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trimStart().startsWith("#")) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

const env = (k: string, d = "") => process.env[k] ?? d;
const flag = (k: string) => /^(1|true|yes|on)$/i.test(env(k));

/** Sign in with Apple needs all four values; with one missing the button stays hidden and the log says why. */
function appleConfig(): Config["providers"]["apple"] {
  if (!env("APPLE_CLIENT_ID")) return null;
  const file = env("APPLE_PRIVATE_KEY_FILE");
  const apple = {
    clientId: env("APPLE_CLIENT_ID"),
    teamId: env("APPLE_TEAM_ID"),
    keyId: env("APPLE_KEY_ID"),
    // the key itself (a .env value may carry \n for line breaks) or the path of the .p8 file
    privateKey: env("APPLE_PRIVATE_KEY").replace(/\\n/g, "\n") || (file && existsSync(resolve(file)) ? readFileSync(resolve(file), "utf8") : ""),
  };
  const missing = Object.entries({ APPLE_TEAM_ID: apple.teamId, APPLE_KEY_ID: apple.keyId, "APPLE_PRIVATE_KEY(_FILE)": apple.privateKey })
    .filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) {
    console.warn(`Sign in with Apple is off: ${missing.join(", ")} missing`);
    return null;
  }
  return apple;
}

export const DEFAULT_UPLOAD_TYPES = [
  "image/png", "image/jpeg", "image/gif", "image/webp",
  "application/pdf", "application/zip", "application/x-7z-compressed", "text/plain",
];

export function loadConfig(overrides: Partial<Record<string, string>> = {}): Config {
  for (const [k, v] of Object.entries(overrides)) if (v !== undefined) process.env[k] = v;
  loadDotenv(resolve(".env"));
  const dataDir = resolve(env("MCPBB_DATA_DIR", "data"));
  loadDotenv(join(dataDir, ".env"));
  mkdirSync(dataDir, { recursive: true });

  let secret = env("MCPBB_SECRET");
  if (!secret) {
    // Generated once and kept next to the database, so sessions survive restarts.
    const f = join(dataDir, "secret.key");
    if (!existsSync(f)) writeFileSync(f, randomBytes(32).toString("base64url"), { mode: 0o600 });
    secret = readFileSync(f, "utf8").trim();
  }

  const port = Number(env("MCPBB_PORT", env("PORT", "3000")));
  const publicUrl = env("MCPBB_PUBLIC_URL", `http://localhost:${port}`).replace(/\/+$/, "");

  const mailMode = env("MCPBB_MAIL_MODE", env("SMTP_HOST") ? "send" : "log");
  const [mode, redirectTo] = mailMode.startsWith("redirect:")
    ? ["redirect" as const, mailMode.slice("redirect:".length)]
    : [(mailMode === "send" ? "send" : "log") as "send" | "log", null];

  return {
    dataDir,
    dbPath: join(dataDir, "forum.db"),
    uploadsDir: join(dataDir, "uploads"),
    publicUrl,
    host: env("MCPBB_HOST", env("HOST", "127.0.0.1")),
    port,
    secret,
    trustProxy: /^\d+$/.test(env("MCPBB_TRUST_PROXY")) ? Number(env("MCPBB_TRUST_PROXY")) : flag("MCPBB_TRUST_PROXY") ? 1 : 0,
    noindex: flag("MCPBB_NOINDEX"),
    themeDir: env("MCPBB_THEME_DIR") ? resolve(env("MCPBB_THEME_DIR")) : null,
    mail: {
      mode,
      redirectTo,
      from: env("MCPBB_MAIL_FROM", env("SMTP_USER", "noreply@localhost")),
      smtp: env("SMTP_HOST")
        ? {
            host: env("SMTP_HOST"),
            port: Number(env("SMTP_PORT", "587")),
            secure: flag("SMTP_SECURE"),
            user: env("SMTP_USER"),
            pass: env("SMTP_PASS"),
          }
        : null,
    },
    uploads: {
      maxBytes: Number(env("MCPBB_MAX_UPLOAD_MB", "20")) * 1024 * 1024,
      types: env("MCPBB_UPLOAD_TYPES") ? env("MCPBB_UPLOAD_TYPES").split(/[\s,]+/).filter(Boolean) : DEFAULT_UPLOAD_TYPES,
    },
    providers: {
      google: env("GOOGLE_CLIENT_ID")
        ? { clientId: env("GOOGLE_CLIENT_ID"), clientSecret: env("GOOGLE_CLIENT_SECRET") }
        : null,
      microsoft: env("MICROSOFT_CLIENT_ID")
        ? {
            clientId: env("MICROSOFT_CLIENT_ID"),
            clientSecret: env("MICROSOFT_CLIENT_SECRET"),
            tenant: env("MICROSOFT_TENANT", "common"),
            label: env("MICROSOFT_LABEL", "Microsoft"),
            // organisations (tenant IDs) whose accounts are vouched for: their addresses and
            // login names may link existing forum accounts, e.g. your own company with tenant=common
            trustedTenants: env("MICROSOFT_TRUSTED_TENANTS").split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean),
          }
        : null,
      apple: appleConfig(),
    },
  };
}

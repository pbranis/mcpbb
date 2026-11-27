/**
 * Sessions, CSRF tokens and the bot checks used on public forms.
 *
 * - Session cookie: random token, only its SHA-256 is stored.
 * - CSRF: HMAC of the session (or of an anonymous browser id) — no state, and
 *   cross-site form posts are rejected by Origin / Sec-Fetch-Site as well.
 * - Bot check: a hidden honeypot field plus a signed timestamp; the server
 *   decides whether the form was filled too fast (not the visitor's clock).
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { limiter } from "../lib/ratelimit.js";
import type { Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { now } from "../db/index.js";
import { randomToken, safeEqual, sha256 } from "../lib/util.js";
import type { Ctx, User } from "../forum/types.js";

export const SESSION_COOKIE = "mcpbb_sid";
const ANON_COOKIE = "mcpbb_bid";
const SESSION_TTL = 60 * 86400;

const secure = (ctx: Ctx) => ctx.config.publicUrl.startsWith("https://");
const hmac = (ctx: Ctx, data: string) => createHmac("sha256", ctx.config.secret).update(data).digest("base64url");

export interface SessionInfo {
  id: string;
  user: User;
  csrf: string;
}

export function createSession(ctx: Ctx, c: Context, user: User): void {
  const token = randomToken(32);
  const t = now();
  ctx.db.run(
    "INSERT INTO sessions (id, user_id, csrf, created_at, expires_at, last_seen_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    sha256(token), user.id, randomToken(16), t, t + SESSION_TTL, t, c.get("ip") ?? null, (c.req.header("user-agent") ?? "").slice(0, 200),
  );
  setCookie(c, SESSION_COOKIE, token, { path: "/", httpOnly: true, sameSite: "Lax", secure: secure(ctx), maxAge: SESSION_TTL });
  ctx.db.run("UPDATE users SET last_seen_at = ? WHERE id = ?", t, user.id);
}

export function loadSession(ctx: Ctx, c: Context): SessionInfo | null {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return null;
  const id = sha256(token);
  const row = ctx.db.get<{ id: string; user_id: number; csrf: string; expires_at: number; last_seen_at: number }>(
    "SELECT id, user_id, csrf, expires_at, last_seen_at FROM sessions WHERE id = ?", id,
  );
  if (!row || row.expires_at < now()) {
    if (row) ctx.db.run("DELETE FROM sessions WHERE id = ?", id);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return null;
  }
  const user = ctx.db.get<User>("SELECT * FROM users WHERE id = ?", row.user_id);
  if (!user || user.status === "banned" || user.status === "deleted") {
    ctx.db.run("DELETE FROM sessions WHERE id = ?", id);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return null;
  }
  // sliding expiry, written at most every 10 minutes
  const t = now();
  if (t - row.last_seen_at > 600) {
    ctx.db.run("UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?", t, t + SESSION_TTL, id);
    ctx.db.run("UPDATE users SET last_seen_at = ? WHERE id = ?", t, user.id);
  }
  return { id, user, csrf: row.csrf };
}

export function destroySession(ctx: Ctx, c: Context): void {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) ctx.db.run("DELETE FROM sessions WHERE id = ?", sha256(token));
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
}

/** CSRF token for this browser: bound to the session, or to an anonymous browser id. */
export function csrfToken(ctx: Ctx, c: Context, session: SessionInfo | null): string {
  if (session) return hmac(ctx, `csrf:s:${session.csrf}`);
  let bid = getCookie(c, ANON_COOKIE);
  if (!bid || bid.length < 20) {
    bid = randomToken(16);
    setCookie(c, ANON_COOKIE, bid, { path: "/", httpOnly: true, sameSite: "Lax", secure: secure(ctx), maxAge: 365 * 86400 });
  }
  return hmac(ctx, `csrf:a:${bid}`);
}

/** Rejects cross-site form posts by Sec-Fetch-Site / Origin (checked before the body is read). */
export function checkOrigin(ctx: Ctx, c: Context): boolean {
  const site = c.req.header("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = c.req.header("origin");
  if (origin && origin !== "null") {
    try {
      if (new URL(origin).host !== new URL(ctx.config.publicUrl).host && new URL(origin).host !== c.req.header("host")) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function checkCsrf(ctx: Ctx, c: Context, session: SessionInfo | null, submitted: string | undefined): boolean {
  if (!checkOrigin(ctx, c) || !submitted) return false;
  return safeEqual(submitted, csrfToken(ctx, c, session));
}

/**
 * Client address. Behind N trusted proxies each one appends the address it saw to
 * X-Forwarded-For, so the client is the N-th entry from the right — entries further
 * left were sent by the client and can be forged.
 */
export function clientIp(ctx: Ctx, c: Context): string {
  const socket = (c.env as any)?.incoming?.socket?.remoteAddress ?? "";
  const hops = ctx.config.trustProxy;
  if (!hops) return socket;
  const chain = (c.req.header("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return chain.length >= hops ? chain[chain.length - hops] : chain[0] ?? socket;
}

// ---------------------------------------------------------------------------
// Bot check for public forms
// ---------------------------------------------------------------------------

export const HONEYPOT = "website";

/** Signed render time, put into a hidden field. */
export function formStamp(ctx: Ctx): string {
  const t = String(Date.now());
  return `${t}.${hmac(ctx, `stamp:${t}`).slice(0, 16)}`;
}

/** "ok" | "bot" (honeypot filled / bad stamp) | "fast" (submitted within minSeconds). */
export function checkFormStamp(ctx: Ctx, body: Record<string, unknown>, minSeconds = 3): "ok" | "bot" | "fast" {
  if (typeof body[HONEYPOT] === "string" && (body[HONEYPOT] as string).length > 0) return "bot";
  const stamp = typeof body._ts === "string" ? body._ts : "";
  const [t, sig] = stamp.split(".");
  if (!t || !sig || !safeEqual(sig, hmac(ctx, `stamp:${t}`).slice(0, 16))) return "bot";
  const age = (Date.now() - Number(t)) / 1000;
  if (age < minSeconds) return "fast";
  if (age > 2 * 86400) return "bot";
  return "ok";
}

// ---------------------------------------------------------------------------
// Proof of work on the registration form. The browser looks for a nonce so that
// SHA-256("<challenge>:<nonce>") starts with `bits` zero bits — about 2^bits
// hashes, a fraction of a second in public/app.js — so bots that do not run
// JavaScript cannot register. The challenge is signed, expires and works once.
// ---------------------------------------------------------------------------
export function powChallenge(ctx: Ctx): string {
  const head = `${Date.now()}.${randomBytes(8).toString("hex")}`;
  return `${head}.${hmac(ctx, `pow:${head}`).slice(0, 16)}`;
}

export function checkPow(ctx: Ctx, challenge: string, nonce: string, bits: number): "ok" | "missing" | "bad" {
  if (bits <= 0) return "ok";
  if (!challenge || !nonce) return "missing";
  const [t, r, sig] = challenge.split(".");
  if (!t || !r || !sig || !safeEqual(sig, hmac(ctx, `pow:${t}.${r}`).slice(0, 16))) return "bad";
  const age = Date.now() - Number(t);
  if (!(age >= 0 && age < 6 * 3600_000) || !/^\d{1,12}$/.test(nonce)) return "bad";
  const head = createHash("sha256").update(`${challenge}:${nonce}`).digest().readUInt32BE(0);
  if (head >= 2 ** (32 - Math.min(bits, 31))) return "bad";
  if (!limiter.hit(`pow:${r}`, 1, 6 * 3600)) return "bad"; // used already
  return "ok";
}

// ---------------------------------------------------------------------------
// One-time tokens (email verification, password reset, email change)
// ---------------------------------------------------------------------------

export function issueToken(ctx: Ctx, kind: string, userId: number, ttl: number, data?: string): string {
  const token = randomToken(24);
  ctx.db.run("DELETE FROM tokens WHERE kind = ? AND user_id = ?", kind, userId);
  ctx.db.run("INSERT INTO tokens (id, kind, user_id, data, expires_at) VALUES (?, ?, ?, ?, ?)", sha256(token), kind, userId, data ?? null, now() + ttl);
  return token;
}

export function consumeToken(ctx: Ctx, kind: string, token: string): { user_id: number; data: string | null } | null {
  const id = sha256(token);
  const row = ctx.db.get<{ user_id: number; data: string | null; expires_at: number; kind: string }>("SELECT * FROM tokens WHERE id = ?", id);
  if (!row || row.kind !== kind) return null;
  ctx.db.run("DELETE FROM tokens WHERE id = ?", id);
  return row.expires_at >= now() ? { user_id: row.user_id, data: row.data } : null;
}

export function peekToken(ctx: Ctx, kind: string, token: string): { user_id: number } | null {
  const row = ctx.db.get<{ user_id: number; expires_at: number; kind: string }>("SELECT * FROM tokens WHERE id = ?", sha256(token));
  return row && row.kind === kind && row.expires_at >= now() ? { user_id: row.user_id } : null;
}

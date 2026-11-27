import { createHash, createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import type { Ctx } from "../src/forum/types.js";
import { Mailer } from "../src/lib/mail.js";
import { configureMarkdown } from "../src/lib/markdown.js";
import { Settings } from "../src/lib/settings.js";
import { createApp } from "../src/web/app.js";

export function testCtx(): Ctx {
  const dir = mkdtempSync(join(tmpdir(), "mcpbb-test-"));
  const config = loadConfig({ MCPBB_DATA_DIR: dir, MCPBB_PUBLIC_URL: "http://forum.test", MCPBB_MAIL_MODE: "log", MCPBB_SECRET: "test-secret" });
  const db = openDb(":memory:");
  const settings = new Settings(db);
  const mail = new Mailer(db, config, () => settings.get("board.title"));
  configureMarkdown(config.publicUrl);
  return { db, config, settings, mail };
}

/** A tiny browser: keeps cookies, follows nothing, extracts CSRF tokens and form stamps. */
export class Browser {
  cookies = new Map<string, string>();
  constructor(public app: ReturnType<typeof createApp>) {}

  async req(method: string, path: string, body?: Record<string, string | string[]>, headers: Record<string, string> = {}) {
    const h: Record<string, string> = { host: "forum.test", ...headers };
    if (this.cookies.size) h.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    let payload: string | undefined;
    if (body) {
      const p = new URLSearchParams();
      for (const [k, v] of Object.entries(body)) for (const x of Array.isArray(v) ? v : [v]) p.append(k, x);
      payload = p.toString();
      h["content-type"] = "application/x-www-form-urlencoded";
      h["content-length"] = String(Buffer.byteLength(payload));
    }
    const res = await this.app.request(`http://forum.test${path}`, { method, headers: h, body: payload });
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(";");
      const [k, ...v] = pair.split("=");
      const val = v.join("=");
      if (/max-age=0/i.test(sc) || val === "") this.cookies.delete(k);
      else this.cookies.set(k, val);
    }
    const text = await res.text();
    return { status: res.status, location: res.headers.get("location"), text, headers: res.headers };
  }

  get(path: string) {
    return this.req("GET", path);
  }

  /** GETs `formPage`, then posts `fields` with the page's CSRF token (and bot stamp, if any). */
  async submit(formPage: string, action: string, fields: Record<string, string | string[]>) {
    const page = await this.get(formPage);
    const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)?.[1] ?? "";
    const ts = page.text.match(/name="_ts" value="([^"]+)"/)?.[1];
    const extra: Record<string, string> = { _csrf: csrf };
    if (ts) {
      // pretend the form was rendered 10 s ago (the stamp is an HMAC with the test secret)
      const t = String(Date.now() - 10_000);
      extra._ts = `${t}.${createHmac("sha256", "test-secret").update(`stamp:${t}`).digest("base64url").slice(0, 16)}`;
    }
    // registration proof of work: solve it like public/app.js does
    const powc = page.text.match(/name="_powc" value="([^"]+)"/)?.[1];
    const bits = Number(page.text.match(/data-bits="(\d+)"/)?.[1] ?? 0);
    if (powc && bits && !("_pow" in fields)) {
      extra._powc = powc;
      extra._pow = solvePow(powc, bits);
    }
    return this.req("POST", action, { ...extra, ...fields });
  }
}

export function solvePow(challenge: string, bits: number): string {
  const limit = 2 ** (32 - bits);
  for (let n = 0; ; n++) if (createHash("sha256").update(`${challenge}:${n}`).digest().readUInt32BE(0) < limit) return String(n);
}

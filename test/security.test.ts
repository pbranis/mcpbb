import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/web/app.js";
import { createUser, getUserByName } from "../src/forum/users.js";
import { safeNext } from "../src/lib/util.js";
import { Browser, testCtx } from "./helpers.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.GOOGLE_CLIENT_ID;
  delete process.env.GOOGLE_CLIENT_SECRET;
});

/** Fakes Google's discovery and token endpoints; the id_token carries the nonce of the login in progress. */
function fakeGoogle(claims: Record<string, unknown>) {
  const state = { nonce: "" };
  globalThis.fetch = (async (url: any) => {
    const u = String(url);
    if (u.includes("openid-configuration")) {
      return new Response(JSON.stringify({ issuer: "https://accounts.google.com", authorization_endpoint: "https://accounts.google.com/auth", token_endpoint: "https://oauth2.googleapis.com/token" }));
    }
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const payload = { iss: "https://accounts.google.com", aud: "cid", exp: Date.now() / 1000 + 600, nonce: state.nonce, ...claims };
    return new Response(JSON.stringify({ id_token: `${b64({ alg: "none" })}.${b64(payload)}.x` }));
  }) as any;
  return state;
}

async function googleLogin(b: Browser, fake: { nonce: string }) {
  const start = await b.get("/auth/google?next=/");
  const q = new URL(start.location!).searchParams;
  fake.nonce = q.get("nonce")!;
  return b.get(`/auth/google/callback?state=${q.get("state")}&code=abc`);
}

describe("security", () => {
  it("does not hand a Google login an account somebody pre-registered with that address", async () => {
    process.env.GOOGLE_CLIENT_ID = "cid";
    process.env.GOOGLE_CLIENT_SECRET = "sec";
    const ctx = testCtx();
    createUser(ctx, { username: "root", email: "root@x.test", password: "password123", role: "admin", emailVerified: true });
    const app = createApp(ctx);
    const attacker = new Browser(app);
    await attacker.submit("/register", "/register", { username: "victimname", email: "victim@gmail.com", password: "attackerpw1", password2: "attackerpw1" });
    expect(getUserByName(ctx, "victimname")!.status).toBe("pending");

    const fake = fakeGoogle({ sub: "g-123", email: "victim@gmail.com", email_verified: true, name: "Victim" });
    const cb = await googleLogin(new Browser(app), fake);
    expect(cb.status).toBe(302);
    const u = getUserByName(ctx, "victimname")!;
    expect(u.status).toBe("active");
    expect(u.password_hash).toBeNull();

    const again = await new Browser(app).submit("/login", "/login", { login: "victimname", password: "attackerpw1", next: "/" });
    expect(again.status).toBe(401);
  });

  it("never stores an email address the provider does not vouch for", async () => {
    process.env.GOOGLE_CLIENT_ID = "cid";
    process.env.GOOGLE_CLIENT_SECRET = "sec";
    const ctx = testCtx();
    createUser(ctx, { username: "root", email: "root@x.test", password: "password123", role: "admin", emailVerified: true });
    const fake = fakeGoogle({ sub: "g-9", email: "someone@else.test", email_verified: false, name: "Mallory" });
    await googleLogin(new Browser(createApp(ctx)), fake);
    expect(getUserByName(ctx, "Mallory")!.email).toBeNull();
  });

  it("only allows same-site paths after login", () => {
    for (const bad of ["//evil.example", "/\t/evil.example", "/\\evil.example", "https://evil.example", "/\n/evil.example", "javascript:alert(1)"]) {
      expect(safeNext(bad)).toBe("/");
    }
    expect(safeNext("/topic/1/x?page=2#p5")).toBe("/topic/1/x?page=2#p5");
  });

  it("does not turn //host paths into redirects", async () => {
    const app = createApp(testCtx());
    const b = new Browser(app);
    expect((await b.get("//evil.example/")).status).toBe(404);
    expect((await b.get("/recent/")).location).toBe("/recent");
  });

  it("refuses uploads from anonymous visitors and bodies without a length before parsing them", async () => {
    const ctx = testCtx();
    const app = createApp(ctx);
    const multipart = await app.request("http://forum.test/forum/1/new", {
      method: "POST", body: "--x--", headers: { host: "forum.test", "content-type": "multipart/form-data; boundary=x", "content-length": "5" },
    });
    expect(multipart.status).toBe(403);
    const chunked = await app.request("http://forum.test/login", {
      method: "POST", body: "a=b", headers: { host: "forum.test", "content-type": "application/x-www-form-urlencoded" },
    });
    expect(chunked.status).toBe(411);
    const big = await app.request("http://forum.test/login", {
      method: "POST", body: "a=b", headers: { host: "forum.test", "content-type": "application/x-www-form-urlencoded", "content-length": String(5 * 1024 * 1024) },
    });
    expect(big.status).toBe(413);
  });

  it("cannot lock another member out by failing their logins", async () => {
    const ctx = testCtx();
    ctx.config.trustProxy = 1;
    createUser(ctx, { username: "owner", email: "o@x.test", password: "rightpass1", role: "admin", emailVerified: true });
    const app = createApp(ctx);
    const attempt = async (b: Browser, password: string, ip: string) => {
      const page = await b.req("GET", "/login", undefined, { "x-forwarded-for": ip });
      const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)![1];
      return b.req("POST", "/login", { _csrf: csrf, login: "owner", password, next: "/" }, { "x-forwarded-for": ip });
    };
    const attacker = new Browser(app);
    const results: number[] = [];
    for (let i = 0; i < 12; i++) results.push((await attempt(attacker, "wrong", "10.0.0.66")).status);
    expect(results.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(results[11]).toBe(429);
    // the owner, from their own address, still gets in
    expect((await attempt(new Browser(app), "rightpass1", "192.0.2.10")).status).toBe(302);
  });

  it("takes the client address from the trusted end of X-Forwarded-For", async () => {
    const { clientIp } = await import("../src/web/security.js");
    const ctx = testCtx();
    ctx.config.trustProxy = 2;
    const fake = (xff: string) => ({ req: { header: (k: string) => (k === "x-forwarded-for" ? xff : undefined) }, env: {} }) as any;
    expect(clientIp(ctx, fake("6.6.6.6, 1.2.3.4, 172.70.0.1"))).toBe("1.2.3.4");
    ctx.config.trustProxy = 0;
    expect(clientIp(ctx, fake("6.6.6.6"))).toBe("");
  });

  it("needs the setup link to create the first administrator", async () => {
    const ctx = testCtx();
    const app = createApp(ctx);
    const b = new Browser(app);
    const page = await b.get("/register");
    expect(page.status).toBe(403);
    const r = await b.submit("/register", "/register", { username: "Intruder", email: "i@x.test", password: "intruder1", password2: "intruder1" });
    expect(r.status).toBe(403);
    expect(getUserByName(ctx, "Intruder")).toBeUndefined();
  });
});

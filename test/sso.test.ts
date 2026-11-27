import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/web/app.js";
import { createUser, getUserByName } from "../src/forum/users.js";
import { Browser, testCtx } from "./helpers.js";

const TRUSTED = "11111111-2222-3333-4444-555555555555";
const OTHER = "99999999-8888-7777-6666-555555555555";

function setup() {
  const ctx = testCtx();
  ctx.config.providers.microsoft = { clientId: "client-1", clientSecret: "s", tenant: "common", label: "Microsoft", trustedTenants: [TRUSTED] };
  const app = createApp(ctx);
  createUser(ctx, { username: "Alice", email: "alice@example.com", password: "alicepass1", emailVerified: true, role: "admin" });
  const pat = createUser(ctx, { username: "PatSmith", email: "pat@company.example", password: "patpass12", emailVerified: true });
  return { ctx, app, pat };
}

/** Signs in through a fake Microsoft: discovery and token endpoint are stubbed, the id_token carries `claims`. */
async function microsoftLogin(b: Browser, claims: Record<string, unknown>) {
  const start = await b.get("/auth/microsoft?next=/recent");
  const auth = new URL(start.location!);
  const nonce = auth.searchParams.get("nonce")!, state = auth.searchParams.get("state")!;
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  vi.stubGlobal("fetch", async (url: string) => {
    if (String(url).includes("openid-configuration")) {
      return new Response(JSON.stringify({ issuer: "x", authorization_endpoint: "https://login.example/auth", token_endpoint: "https://login.example/token" }));
    }
    const idToken = `${b64({ alg: "none" })}.${b64({ aud: "client-1", nonce, exp: Math.floor(Date.now() / 1000) + 600, ...claims })}.sig`;
    return new Response(JSON.stringify({ id_token: idToken }));
  });
  return b.get(`/auth/microsoft/callback?code=c&state=${encodeURIComponent(state)}`);
}

const work = (tid: string, upn: string) => ({
  iss: `https://login.microsoftonline.com/${tid}/v2.0`, tid, oid: "oid-" + upn, sub: "sub-" + upn, preferred_username: upn, name: "Pat Smith",
});

afterEach(() => vi.unstubAllGlobals());

describe("work accounts assigned in advance", () => {
  it("signs the assigned work account into the existing member, once and for good", async () => {
    const { ctx, app, pat } = setup();
    ctx.db.run("INSERT INTO user_identities (provider, subject, user_id, email, created_at) VALUES ('microsoft', 'login:pat.smith@corp.onmicrosoft.com', ?, NULL, 0)", pat.id);
    const b = new Browser(app);
    const r = await microsoftLogin(b, work(TRUSTED, "Pat.Smith@corp.onmicrosoft.com"));
    expect(r.location).toBe("/recent");
    expect((await b.get("/settings")).text).toContain("PatSmith");
    const ids = ctx.db.all<{ subject: string; user_id: number }>("SELECT subject, user_id FROM user_identities WHERE provider = 'microsoft'");
    expect(ids).toEqual([{ subject: `${TRUSTED}:oid-Pat.Smith@corp.onmicrosoft.com`, user_id: pat.id }]);
    expect(getUserByName(ctx, "Pat Smith")).toBeFalsy();
  });

  it("ignores the assignment for the same login name from another organisation", async () => {
    const { ctx, app, pat } = setup();
    ctx.db.run("INSERT INTO user_identities (provider, subject, user_id, email, created_at) VALUES ('microsoft', 'login:pat.smith@corp.onmicrosoft.com', ?, NULL, 0)", pat.id);
    const b = new Browser(app);
    await microsoftLogin(b, work(OTHER, "pat.smith@corp.onmicrosoft.com"));
    const ids = ctx.db.all<{ subject: string; user_id: number }>("SELECT subject, user_id FROM user_identities WHERE provider = 'microsoft' ORDER BY subject");
    expect(ids.find((i) => i.subject.startsWith(OTHER))!.user_id).not.toBe(pat.id);
    expect(ids.some((i) => i.subject === "login:pat.smith@corp.onmicrosoft.com")).toBe(true);
  });

  it("links a trusted organisation's account by e-mail, but not a personal account's", async () => {
    const { ctx, app, pat } = setup();
    await microsoftLogin(new Browser(app), work(TRUSTED, "pat@company.example"));
    expect(ctx.db.value<number>("SELECT user_id FROM user_identities WHERE provider = 'microsoft'")).toBe(pat.id);
    const consumer = { ...work("9188040d-6c67-4c5b-b112-36a304b66dad", "alice@example.com"), oid: "personal", name: "Alice P" };
    await microsoftLogin(new Browser(app), consumer);
    const alice = getUserByName(ctx, "Alice")!;
    expect(ctx.db.value<number>("SELECT COUNT(*) FROM user_identities WHERE user_id = ?", alice.id)).toBe(0);
  });
});

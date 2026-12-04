import { generateKeyPairSync, verify } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/web/app.js";
import { createUser, getUserByName } from "../src/forum/users.js";
import { Browser, testCtx } from "./helpers.js";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

function setup() {
  const ctx = testCtx();
  ctx.config.providers.apple = { clientId: "com.example.forum", teamId: "TEAM123456", keyId: "KEY1234567", privateKey: PEM };
  const app = createApp(ctx);
  createUser(ctx, { username: "Alice", email: "alice@example.com", password: "alicepass1", emailVerified: true, role: "admin" });
  return { ctx, app };
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

/** Fakes Apple's discovery and token endpoints; records what the token request carried. */
function fakeApple(claims: (nonce: string) => Record<string, unknown>, nonce: { value: string }) {
  const seen: { body?: URLSearchParams } = {};
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (String(url).includes("openid-configuration")) {
      return new Response(JSON.stringify({ issuer: "https://appleid.apple.com", authorization_endpoint: "https://appleid.apple.com/auth/authorize", token_endpoint: "https://appleid.apple.com/auth/token" }));
    }
    seen.body = new URLSearchParams(String(init?.body ?? ""));
    const payload = { iss: "https://appleid.apple.com", aud: "com.example.forum", exp: Math.floor(Date.now() / 1000) + 600, nonce: nonce.value, ...claims(nonce.value) };
    return new Response(JSON.stringify({ id_token: `${b64({ alg: "none" })}.${b64(payload)}.x` }));
  });
  return seen;
}

/** Starts the sign-in, then posts Apple's answer the way Safari would: cross-site, no CSRF token. */
async function appleLogin(b: Browser, claims: Record<string, unknown>, user?: unknown, state?: string) {
  const nonce = { value: "" };
  const seen = fakeApple(() => claims, nonce);
  const start = await b.get("/auth/apple?next=/recent");
  const q = new URL(start.location!).searchParams;
  nonce.value = q.get("nonce")!;
  const form: Record<string, string> = { state: state ?? q.get("state")!, code: "c0de" };
  if (user) form.user = JSON.stringify(user);
  const res = await b.req("POST", "/auth/apple/callback", form, { origin: "https://appleid.apple.com", "sec-fetch-site": "cross-site" });
  return { start, q, res, seen };
}

afterEach(() => vi.unstubAllGlobals());

describe("Sign in with Apple", () => {
  it("shows the button and asks Apple for a form_post answer, keeping the state cookie for a cross-site POST", async () => {
    const { app } = setup();
    expect((await new Browser(app).get("/login")).text).toContain('href="/auth/apple?next=');
    const nonce = { value: "" };
    fakeApple(() => ({}), nonce);
    const start = await new Browser(app).get("/auth/apple");
    const q = new URL(start.location!).searchParams;
    expect(start.location).toMatch(/^https:\/\/appleid\.apple\.com\/auth\/authorize\?/);
    expect(q.get("response_mode")).toBe("form_post");
    expect(q.get("scope")).toBe("name email");
    expect(q.get("redirect_uri")).toBe("http://forum.test/auth/apple/callback");
    expect(q.has("code_challenge")).toBe(false);
    const cookie = start.headers.getSetCookie().find((s) => s.startsWith("mcpbb_oidc="))!;
    expect(cookie).toMatch(/SameSite=None/i);
    expect(cookie).toMatch(/Secure/i);
  });

  it("creates a member from the first answer, with the name Apple sends only once", async () => {
    const { ctx, app } = setup();
    const b = new Browser(app);
    const { res, seen } = await appleLogin(b, { sub: "001234.abcd", email: "jane@privaterelay.appleid.com", email_verified: "true" }, { name: { firstName: "Jane", lastName: "Doe" } });
    expect(res.status).toBe(303);
    expect(res.location).toBe("/recent");
    const jane = getUserByName(ctx, "Jane Doe")!;
    expect(jane.email).toBe("jane@privaterelay.appleid.com");
    expect(jane.email_verified).toBeTruthy();
    expect((await b.get("/settings")).text).toContain("Jane Doe");

    // the client secret: an ES256 JWT for this team and Services ID, signed with the .p8 key; no PKCE verifier
    const secret = seen.body!.get("client_secret")!;
    const [h, p, s] = secret.split(".");
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "ES256", kid: "KEY1234567" });
    expect(JSON.parse(Buffer.from(p, "base64url").toString())).toMatchObject({ iss: "TEAM123456", sub: "com.example.forum", aud: "https://appleid.apple.com" });
    expect(verify("sha256", Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url"))).toBe(true);
    expect(seen.body!.has("code_verifier")).toBe(false);

    // the next sign-in carries no name and lands in the same account
    const again = await appleLogin(new Browser(app), { sub: "001234.abcd", email: "jane@privaterelay.appleid.com", email_verified: "true" });
    expect(again.res.status).toBe(303);
    expect(ctx.db.value<number>("SELECT COUNT(*) FROM users")).toBe(2);
  });

  it("links an existing member by the verified address", async () => {
    const { ctx, app } = setup();
    const { res } = await appleLogin(new Browser(app), { sub: "009.alice", email: "alice@example.com", email_verified: true });
    expect(res.status).toBe(303);
    expect(ctx.db.value<number>("SELECT user_id FROM user_identities WHERE provider = 'apple'")).toBe(getUserByName(ctx, "Alice")!.id);
  });

  it("refuses an answer whose state does not match the browser's", async () => {
    const { ctx, app } = setup();
    const { res } = await appleLogin(new Browser(app), { sub: "x", email: "eve@example.com", email_verified: true }, undefined, "forged");
    expect(res.status).toBe(400);
    expect(ctx.db.value<number>("SELECT COUNT(*) FROM users")).toBe(1);
  });

  it("keeps the CSRF checks on every other POST, the other providers' callbacks included", async () => {
    const { app } = setup();
    const b = new Browser(app);
    const cross = { origin: "https://evil.example", "sec-fetch-site": "cross-site" };
    expect((await b.req("POST", "/auth/google/callback", { state: "s", code: "c" }, cross)).status).toBe(403);
    expect((await b.req("POST", "/login", { login: "Alice", password: "alicepass1" }, cross)).status).toBe(403);
    // and Apple's callback is POST only
    expect((await b.get("/auth/apple/callback?state=s&code=c")).status).toBe(404);
  });

  it("stays off, with a warning, while part of the configuration is missing", async () => {
    const { loadConfig } = await import("../src/config.js");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const config = loadConfig({ MCPBB_DATA_DIR: testCtx().config.dataDir, MCPBB_SECRET: "x", APPLE_CLIENT_ID: "com.example.forum", APPLE_TEAM_ID: "T" });
    expect(config.providers.apple).toBeNull();
    expect(warn.mock.calls[0][0]).toMatch(/APPLE_KEY_ID, APPLE_PRIVATE_KEY/);
    warn.mockRestore();
    delete process.env.APPLE_CLIENT_ID;
    delete process.env.APPLE_TEAM_ID;
  });
});

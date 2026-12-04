import { createHash, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { openDb } from "../src/db/index.js";
import { Settings } from "../src/lib/settings.js";
import { Mailer } from "../src/lib/mail.js";
import { translator } from "../src/lib/i18n.js";
import type { Config } from "../src/config.js";
import type { Ctx } from "../src/forum/types.js";
import { createUser, getUser } from "../src/forum/users.js";
import type { AppEnv } from "../src/web/env.js";
import { mcpRoutes } from "../src/mcp/routes.js";
import { resetRateLimits, assertPublicHost, isPrivateAddress } from "../src/mcp/net.js";
import { setCimdFetcher, redirectMatches } from "../src/mcp/oauth.js";

const ORIGIN = "https://forum.test";

function makeCtx(): Ctx {
  const db = openDb(":memory:");
  const config: Config = {
    dataDir: "/nonexistent", dbPath: ":memory:", uploadsDir: "/nonexistent/uploads", publicUrl: ORIGIN,
    host: "127.0.0.1", port: 0, secret: "test-secret-0123456789abcdef", trustProxy: 0, noindex: false, themeDir: null,
    mail: { mode: "log", redirectTo: null, from: "noreply@forum.test", smtp: null },
    uploads: { maxBytes: 1024 * 1024, types: [] },
    providers: { google: null, microsoft: null, apple: null },
  };
  const settings = new Settings(db);
  const mail = new Mailer(db, config, () => settings.get("board.title"));
  return { db, config, settings, mail };
}

function makeApp(ctx: Ctx) {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    const uid = c.req.header("x-test-user");
    c.set("user", uid ? getUser(ctx, Number(uid)) ?? null : null);
    c.set("csrf", `csrf-${uid ?? "anon"}`);
    c.set("t", translator("en"));
    c.set("locale", "en");
    c.set("ip", "203.0.113.7");
    c.set("render", async (title, body, opts) => c.html(`<!doctype html><title>${title}</title>${await (body as any).toString()}`, (opts?.status ?? 200) as any));
    await next();
  });
  app.route("/", mcpRoutes(ctx));
  return app;
}

const pkce = () => {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};
const form = (o: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(o).toString(),
});
const field = (html: string, name: string) => html.match(new RegExp(`name="${name}" value="([^"]*)"`))?.[1] ?? "";

interface Setup { ctx: Ctx; app: ReturnType<typeof makeApp>; adminId: number; memberId: number }

function setup(): Setup {
  const ctx = makeCtx();
  const admin = createUser(ctx, { username: "alice", email: "alice@example.com", password: "password123", emailVerified: true, role: "admin" });
  ctx.db.run("UPDATE users SET mcp_scopes = 'forum.read forum.write forum.moderate' WHERE id = ?", admin.id);
  const member = createUser(ctx, { username: "bob", email: "bob@example.com", password: "password123", emailVerified: true });
  return { ctx, app: makeApp(ctx), adminId: admin.id, memberId: member.id };
}

async function register(app: Setup["app"], redirect = "http://127.0.0.1:5555/callback") {
  const res = await app.request("/oauth/register", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test client", redirect_uris: [redirect] }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { client_id: string };
}

/** Runs the consent page and returns the authorization code. */
async function authorize(s: Setup, clientId: string, opts: { user?: number; scope?: string; redirect?: string; grants?: Record<string, string> } = {}) {
  const { verifier, challenge } = pkce();
  const params: Record<string, string> = {
    response_type: "code", client_id: clientId, redirect_uri: opts.redirect ?? "http://127.0.0.1:5555/callback",
    code_challenge: challenge, code_challenge_method: "S256", state: "xyz", resource: `${ORIGIN}/mcp`,
    ...(opts.scope ? { scope: opts.scope } : {}),
  };
  const user = String(opts.user ?? s.adminId);
  const page = await s.app.request(`/oauth/authorize?${new URLSearchParams(params)}`, { headers: { "x-test-user": user } });
  expect(page.status).toBe(200);
  const html = await page.text();
  const res = await s.app.request("/oauth/authorize", {
    ...form({ ...params, consent: field(html, "consent"), exp: field(html, "exp"), _csrf: `csrf-${user}`, decision: "allow", ...(opts.grants ?? { grant_write: "1" }) }),
    headers: { "content-type": "application/x-www-form-urlencoded", "x-test-user": user },
  });
  expect(res.status).toBe(302);
  const loc = new URL(res.headers.get("location")!);
  return { loc, code: loc.searchParams.get("code")!, verifier, redirect: params.redirect_uri, html };
}

async function token(app: Setup["app"], body: Record<string, string>) {
  const res = await app.request("/oauth/token", form(body));
  return { status: res.status, body: (await res.json()) as any };
}

const rpc = (app: Setup["app"], accessToken: string, method: string, params: any = {}, id = 1) =>
  app.request("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}`, accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });

beforeEach(() => resetRateLimits());

describe("metadata", () => {
  it("publishes RFC 8414 and RFC 9728 documents", async () => {
    const s = setup();
    const as = (await (await s.app.request("/.well-known/oauth-authorization-server")).json()) as any;
    expect(as.issuer).toBe(ORIGIN);
    expect(as.token_endpoint).toBe(`${ORIGIN}/oauth/token`);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
    expect(as.client_id_metadata_document_supported).toBe(true);
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const pr = (await (await s.app.request(path)).json()) as any;
      expect(pr.resource).toBe(`${ORIGIN}/mcp`);
      expect(pr.authorization_servers).toEqual([ORIGIN]);
      expect(pr.scopes_supported).toEqual(["forum.read", "forum.write", "forum.moderate"]);
    }
  });

  it("answers 401 with a resource_metadata challenge", async () => {
    const s = setup();
    const res = await s.app.request("/mcp", { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    const bad = await rpc(s.app, "mcpbb_at_nope", "tools/list");
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect((await s.app.request("/mcp")).status).toBe(405);
  });
});

describe("authorization code flow", () => {
  it("DCR → consent → token → MCP → refresh rotation → reuse detection", async () => {
    const s = setup();
    const { client_id } = await register(s.app);

    // anonymous visitor is sent to the login page first
    const { challenge } = pkce();
    const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: "http://127.0.0.1:5555/callback", code_challenge: challenge, code_challenge_method: "S256" });
    const anon = await s.app.request(`/oauth/authorize?${q}`);
    expect(anon.status).toBe(302);
    expect(anon.headers.get("location")).toMatch(/^\/login\?next=%2Foauth%2Fauthorize%3F/);

    const a = await authorize(s, client_id);
    expect(a.html).toContain("Test client");
    expect(a.loc.searchParams.get("state")).toBe("xyz");
    expect(a.loc.searchParams.get("iss")).toBe(ORIGIN);
    expect(a.code).toMatch(/^mcpbb_ac_/);

    const t1 = await token(s.app, { grant_type: "authorization_code", code: a.code, client_id, redirect_uri: a.redirect, code_verifier: a.verifier, resource: `${ORIGIN}/mcp` });
    expect(t1.status).toBe(200);
    expect(t1.body.access_token).toMatch(/^mcpbb_at_/);
    expect(t1.body.refresh_token).toMatch(/^mcpbb_rt_/);
    // moderation was offered but not ticked
    expect(t1.body.scope).toBe("forum.read forum.write");

    const init = await rpc(s.app, t1.body.access_token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.status).toBe(200);
    const initBody = (await init.json()) as any;
    expect(initBody.result.protocolVersion).toBe("2025-06-18");
    expect(initBody.result.instructions).toContain("whats_new");

    const list = (await (await rpc(s.app, t1.body.access_token, "tools/list")).json()) as any;
    const names = list.result.tools.map((x: any) => x.name);
    expect(names).toContain("reply");
    expect(names).not.toContain("approve_post");

    // refresh rotation
    const t2 = await token(s.app, { grant_type: "refresh_token", refresh_token: t1.body.refresh_token, client_id });
    expect(t2.status).toBe(200);
    expect(t2.body.refresh_token).not.toBe(t1.body.refresh_token);
    expect((await rpc(s.app, t1.body.access_token, "tools/list")).status).toBe(401); // old access token died
    expect((await rpc(s.app, t2.body.access_token, "tools/list")).status).toBe(200);

    // reusing the old refresh token revokes the whole grant
    const reuse = await token(s.app, { grant_type: "refresh_token", refresh_token: t1.body.refresh_token, client_id });
    expect(reuse.status).toBe(400);
    expect(reuse.body.error).toBe("invalid_grant");
    expect((await rpc(s.app, t2.body.access_token, "tools/list")).status).toBe(401);
    const t3 = await token(s.app, { grant_type: "refresh_token", refresh_token: t2.body.refresh_token, client_id });
    expect(t3.body.error).toBe("invalid_grant");
    expect(s.ctx.db.value("SELECT COUNT(*) FROM audit_log WHERE action = 'oauth.revoke'")).toBe(1);
  });

  it("reusing an authorization code revokes what it issued", async () => {
    const s = setup();
    const { client_id } = await register(s.app);
    const a = await authorize(s, client_id);
    const body = { grant_type: "authorization_code", code: a.code, client_id, redirect_uri: a.redirect, code_verifier: a.verifier };
    const t1 = await token(s.app, body);
    expect(t1.status).toBe(200);
    const again = await token(s.app, body);
    expect(again.body.error).toBe("invalid_grant");
    expect((await rpc(s.app, t1.body.access_token, "tools/list")).status).toBe(401);
  });

  it("rejects a wrong PKCE verifier, redirect_uri or client", async () => {
    const s = setup();
    const { client_id } = await register(s.app);
    const other = await register(s.app);
    const a = await authorize(s, client_id);
    expect((await token(s.app, { grant_type: "authorization_code", code: a.code, client_id, redirect_uri: a.redirect, code_verifier: pkce().verifier })).body.error).toBe("invalid_grant");
    const b = await authorize(s, client_id);
    expect((await token(s.app, { grant_type: "authorization_code", code: b.code, client_id, redirect_uri: "http://127.0.0.1:5555/other", code_verifier: b.verifier })).body.error).toBe("invalid_grant");
    const c = await authorize(s, client_id);
    expect((await token(s.app, { grant_type: "authorization_code", code: c.code, client_id: other.client_id, redirect_uri: c.redirect, code_verifier: c.verifier })).body.error).toBe("invalid_grant");
    expect((await token(s.app, { grant_type: "authorization_code", code: c.code, client_id, redirect_uri: c.redirect, code_verifier: c.verifier, resource: "https://evil.test/mcp" })).body.error).toBe("invalid_target");
  });

  it("matches loopback redirects on any port, others exactly", async () => {
    expect(redirectMatches(["http://127.0.0.1:5555/callback"], "http://127.0.0.1:61234/callback")).toBe(true);
    expect(redirectMatches(["http://localhost/cb"], "http://127.0.0.1:9/cb")).toBe(true);
    expect(redirectMatches(["http://127.0.0.1:5555/callback"], "http://127.0.0.1:5555/other")).toBe(false);
    expect(redirectMatches(["https://claude.ai/api/mcp/auth_callback"], "https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(redirectMatches(["https://claude.ai/api/mcp/auth_callback"], "https://claude.ai/api/mcp/auth_callback?x=1")).toBe(false);
    const s = setup();
    const { client_id } = await register(s.app);
    const a = await authorize(s, client_id, { redirect: "http://127.0.0.1:40000/callback" });
    expect(a.loc.port).toBe("40000");
  });

  it("refuses tampered or expired consent forms and honours deny", async () => {
    const s = setup();
    const { client_id } = await register(s.app);
    const { challenge } = pkce();
    const params = { response_type: "code", client_id, redirect_uri: "http://127.0.0.1:5555/callback", code_challenge: challenge, code_challenge_method: "S256", state: "s1" };
    const hdr = { "x-test-user": String(s.adminId) };
    const html = await (await s.app.request(`/oauth/authorize?${new URLSearchParams(params)}`, { headers: hdr })).text();
    const post = (extra: Record<string, string>, p = params) =>
      s.app.request("/oauth/authorize", { ...form({ ...p, consent: field(html, "consent"), exp: field(html, "exp"), ...extra }), headers: { "content-type": "application/x-www-form-urlencoded", ...hdr } });
    // changed redirect target after signing
    expect((await post({ decision: "allow" }, { ...params, state: "other" })).status).toBe(400);
    // two decisions / unknown decision
    expect((await post({ decision: "maybe" })).status).toBe(400);
    // a different session (csrf binding) cannot reuse the form
    s.ctx.db.run("UPDATE users SET mcp_scopes = 'forum.read' WHERE id = ?", s.memberId);
    const stolen = await s.app.request("/oauth/authorize", {
      ...form({ ...params, consent: field(html, "consent"), exp: field(html, "exp"), decision: "allow" }),
      headers: { "content-type": "application/x-www-form-urlencoded", "x-test-user": String(s.memberId) },
    });
    expect(stolen.status).toBe(400);
    const deny = await post({ decision: "deny" });
    expect(deny.status).toBe(302);
    const loc = new URL(deny.headers.get("location")!);
    expect(loc.searchParams.get("error")).toBe("access_denied");
    expect(loc.searchParams.get("state")).toBe("s1");
  });

  it("refuses unregistered redirect URIs without redirecting", async () => {
    const s = setup();
    const { client_id } = await register(s.app);
    const { challenge } = pkce();
    const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: "https://evil.test/cb", code_challenge: challenge, code_challenge_method: "S256" });
    const res = await s.app.request(`/oauth/authorize?${q}`, { headers: { "x-test-user": String(s.adminId) } });
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    const plain = new URLSearchParams({ response_type: "code", client_id, redirect_uri: "http://127.0.0.1:5555/callback", code_challenge: "short" });
    expect((await s.app.request(`/oauth/authorize?${plain}`, { headers: { "x-test-user": String(s.adminId) } })).status).toBe(400);
  });

  it("shows no-access to members without MCP rights", async () => {
    const s = setup();
    const { client_id } = await register(s.app);
    const { challenge } = pkce();
    const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: "http://127.0.0.1:5555/callback", code_challenge: challenge, code_challenge_method: "S256" });
    const res = await s.app.request(`/oauth/authorize?${q}`, { headers: { "x-test-user": String(s.memberId) } });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("no MCP access");
  });

  it("supports Client ID Metadata Documents", async () => {
    const s = setup();
    const clientId = "https://client.example/oauth/metadata.json";
    setCimdFetcher(async (url) => ({
      status: 200,
      body: Buffer.from(JSON.stringify({ client_id: url, client_name: "Example App", redirect_uris: ["https://client.example/callback"] })),
    }));
    const a = await authorize(s, clientId, { redirect: "https://client.example/callback" });
    expect(a.html).toContain("Example App");
    expect(a.html).toContain("client.example");
    const t1 = await token(s.app, { grant_type: "authorization_code", code: a.code, client_id: clientId, redirect_uri: a.redirect, code_verifier: a.verifier });
    expect(t1.status).toBe(200);
    // document whose client_id differs from its URL
    setCimdFetcher(async () => ({ status: 200, body: Buffer.from(JSON.stringify({ client_id: "https://other.example/x", redirect_uris: ["https://other.example/cb"] })) }));
    const { challenge } = pkce();
    const q = new URLSearchParams({ response_type: "code", client_id: "https://client2.example/meta", redirect_uri: "https://other.example/cb", code_challenge: challenge, code_challenge_method: "S256" });
    expect((await s.app.request(`/oauth/authorize?${q}`, { headers: { "x-test-user": String(s.adminId) } })).status).toBe(400);
  });

  it("revokes via /oauth/revoke", async () => {
    const s = setup();
    const { client_id } = await register(s.app);
    const a = await authorize(s, client_id);
    const t1 = await token(s.app, { grant_type: "authorization_code", code: a.code, client_id, redirect_uri: a.redirect, code_verifier: a.verifier });
    expect((await s.app.request("/oauth/revoke", form({ token: t1.body.refresh_token }))).status).toBe(200);
    expect((await rpc(s.app, t1.body.access_token, "tools/list")).status).toBe(401);
    expect((await s.app.request("/oauth/revoke", form({ token: "garbage" }))).status).toBe(200);
  });

  it("validates DCR input and supports confidential clients", async () => {
    const s = setup();
    const bad = await s.app.request("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://evil.test/cb"] }) });
    expect(bad.status).toBe(400);
    const res = await s.app.request("/oauth/register", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Secret", redirect_uris: ["https://app.example/cb"], token_endpoint_auth_method: "client_secret_basic" }),
    });
    const reg = (await res.json()) as any;
    expect(reg.client_secret).toBeTruthy();
    const a = await authorize(s, reg.client_id, { redirect: "https://app.example/cb" });
    const body = new URLSearchParams({ grant_type: "authorization_code", code: a.code, redirect_uri: a.redirect, code_verifier: a.verifier }).toString();
    const noAuth = await s.app.request("/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body + `&client_id=${reg.client_id}` });
    expect(noAuth.status).toBe(401);
    const basic = Buffer.from(`${reg.client_id}:${reg.client_secret}`).toString("base64");
    const ok = await s.app.request("/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${basic}` }, body });
    expect(ok.status).toBe(200);
  });
});

describe("SSRF guard", () => {
  it("blocks private and special addresses", async () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.1.1", "172.16.0.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "::ffff:127.0.0.1"]) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    expect(isPrivateAddress("93.184.216.34")).toBe(false);
    await expect(assertPublicHost("localhost")).rejects.toThrow();
    await expect(assertPublicHost("127.0.0.1")).rejects.toThrow();
    await expect(assertPublicHost("box.ts.net")).rejects.toThrow();
  });
});

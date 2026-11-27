/**
 * HTTP endpoints of the MCP server and its OAuth authorization server:
 *
 *   POST /mcp                                   JSON-RPC (Streamable HTTP, stateless)
 *   GET  /.well-known/oauth-protected-resource[/mcp]   RFC 9728
 *   GET  /.well-known/oauth-authorization-server       RFC 8414
 *   GET|POST /oauth/authorize                   consent page (logged-in forum user)
 *   POST /oauth/token | /oauth/register | /oauth/revoke
 */
import { Hono } from "hono";
import type { Ctx } from "../forum/types.js";
import { mcpScopesOf, type McpScope } from "../forum/users.js";
import type { AppEnv, C } from "../web/env.js";
import { handleMcp } from "./protocol.js";
import { NetError, overLimit, readBodyText, tooManyRequests } from "./net.js";
import {
  AUTHORIZE_PARAMS, OAuthError, SCOPES, authenticateClient, authorizationServerMetadata, checkConsentToken, createCode,
  exchangeCode, knownClient, mcpResource, newConsent, origin, protectedResourceMetadata, redirectMatches, refreshTokens,
  registerClient, requestedScopes, resolveClient, resourceMatches, revokeToken, verifyBearer, type OAuthClient,
} from "./oauth.js";

const DEFAULT_ORIGINS = ["https://claude.ai", "https://claude.com", "https://chatgpt.com", "https://chat.openai.com"];

function originAllowed(requestOrigin: string | null, own: string): boolean {
  if (!requestOrigin) return true; // server-to-server clients (Claude, ChatGPT) send no Origin
  const extra = (process.env.MCPBB_MCP_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if ([new URL(own).origin, ...DEFAULT_ORIGINS, ...extra].includes(requestOrigin)) return true;
  // local tools (MCP Inspector, Claude Code) — a token is required anyway
  return /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(requestOrigin);
}

const MCP_CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, GET, DELETE, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, accept, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id, last-event-id",
  "access-control-expose-headers": "www-authenticate, mcp-protocol-version",
};

// 600 calls per 5 minutes per grant / token (every batch element counts)
const WINDOW = 5 * 60_000;
const LIMIT = 600;
const MAX_BATCH = 20;
const MAX_BODY = 2 * 1024 * 1024;

function json(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(body == null ? null : JSON.stringify(body), {
    status,
    headers: { ...(body == null ? {} : { "content-type": "application/json" }), "cache-control": "no-store", ...extra },
  });
}

const rpcErr = (code: number, message: string) => ({ jsonrpc: "2.0", id: null, error: { code, message } });

export function mcpRoutes(ctx: Ctx): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const ip = (c: C) => c.var.ip || "unknown";

  // ---- metadata ------------------------------------------------------------
  const meta = (body: unknown) =>
    json(body, 200, { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" });
  app.get("/.well-known/oauth-protected-resource", () => meta(protectedResourceMetadata(ctx)));
  app.get("/.well-known/oauth-protected-resource/mcp", () => meta(protectedResourceMetadata(ctx)));
  app.get("/.well-known/oauth-authorization-server", () => meta(authorizationServerMetadata(ctx)));

  // ---- /mcp ----------------------------------------------------------------
  app.options("/mcp", () => new Response(null, { status: 204, headers: MCP_CORS }));
  app.get("/mcp", () => json(null, 405, { allow: "POST, OPTIONS", ...MCP_CORS }));
  app.delete("/mcp", () => json(null, 405, { allow: "POST, OPTIONS", ...MCP_CORS }));
  app.post("/mcp", async (c) => {
    const own = origin(ctx);
    if (!originAllowed(c.req.header("origin") ?? null, own)) return json(rpcErr(-32600, "Origin not allowed"), 403, MCP_CORS);
    const challenge = (extra = "") =>
      `Bearer resource_metadata="${own}/.well-known/oauth-protected-resource/mcp", scope="${SCOPES.join(" ")}"${extra}`;
    const m = (c.req.header("authorization") ?? "").match(/^Bearer\s+(.+)$/i);
    if (!m) return json(rpcErr(-32001, "Authorization required"), 401, { ...MCP_CORS, "www-authenticate": challenge() });
    const principal = verifyBearer(ctx, m[1].trim());
    if (!principal) {
      return json(rpcErr(-32001, "Invalid or expired token"), 401, {
        ...MCP_CORS,
        "www-authenticate": challenge(', error="invalid_token", error_description="The access token is invalid, expired or lost its permissions"'),
      });
    }
    const limited = (cost: number) => overLimit("mcp:" + principal.key, LIMIT, WINDOW, cost);
    if (limited(1)) return json(rpcErr(-32000, "Too many requests"), 429, { ...MCP_CORS, "retry-after": "60" });

    let payload: unknown;
    try {
      payload = JSON.parse(await readBodyText(c.req.raw, MAX_BODY));
    } catch (e) {
      if (e instanceof NetError && e.code === "too_large") return json(rpcErr(-32600, e.message), 413, MCP_CORS);
      return json(rpcErr(-32700, "Parse error"), 400, MCP_CORS);
    }
    if (Array.isArray(payload)) {
      if (payload.length > MAX_BATCH) return json(rpcErr(-32600, `Batch too large (max ${MAX_BATCH}).`), 400, MCP_CORS);
      if (payload.length > 1 && limited(payload.length - 1)) return json(rpcErr(-32000, "Too many requests"), 429, { ...MCP_CORS, "retry-after": "60" });
    }
    const res = await handleMcp(ctx, payload, principal, c.req.header("mcp-protocol-version") ?? null);
    return json(res.body, res.status, MCP_CORS);
  });

  // ---- client registration (RFC 7591) -------------------------------------
  const oauthCors = (methods = "POST, OPTIONS") => ({
    "access-control-allow-origin": "*",
    "access-control-allow-methods": methods,
    "access-control-allow-headers": "content-type, authorization",
  });
  const oauthErr = (error: string, description: string, status: number) => {
    const h: Record<string, string> = { pragma: "no-cache", ...oauthCors() };
    if (status === 401) h["www-authenticate"] = 'Basic realm="oauth"';
    return json({ error, error_description: description }, status, h);
  };
  for (const p of ["/oauth/register", "/oauth/token", "/oauth/revoke"]) {
    app.options(p, () => new Response(null, { status: 204, headers: oauthCors() }));
  }

  app.post("/oauth/register", async (c) => {
    // a client registers once when connecting — 20 per hour per address is plenty
    if (overLimit("register:" + ip(c), 20, 3600_000)) return tooManyRequests(600);
    let body: any;
    try {
      body = JSON.parse(await readBodyText(c.req.raw, 64 * 1024));
    } catch (e) {
      if (e instanceof NetError && e.code === "too_large") return oauthErr("invalid_client_metadata", "Body too large.", 413);
      return oauthErr("invalid_client_metadata", "Body must be JSON.", 400);
    }
    try {
      return json(registerClient(ctx, body), 201, oauthCors());
    } catch (e: any) {
      if (e instanceof OAuthError) return oauthErr(e.code, e.message, e.status);
      console.error("[oauth register]", e);
      return oauthErr("server_error", "Registration failed.", 500);
    }
  });

  // ---- token endpoint ------------------------------------------------------
  app.post("/oauth/token", async (c) => {
    if (overLimit("token:" + ip(c), 120, 600_000)) return tooManyRequests(120);
    let p: Record<string, string> = {};
    try {
      const text = await readBodyText(c.req.raw, 64 * 1024);
      const type = c.req.header("content-type") ?? "";
      const raw = type.includes("application/json") ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text));
      for (const [k, v] of Object.entries(raw ?? {})) if (typeof v === "string") p[k] = v;
    } catch (e) {
      if (e instanceof NetError && e.code === "too_large") return oauthErr("invalid_request", "Body too large.", 413);
      return oauthErr("invalid_request", "Cannot read the request body.", 400);
    }
    // client authentication: HTTP Basic, or client_id (+ client_secret) in the body
    let clientId = p.client_id ?? "";
    let secret: string | null = p.client_secret ?? null;
    const auth = c.req.header("authorization") ?? "";
    if (/^basic /i.test(auth)) {
      try {
        const [id, sec] = Buffer.from(auth.slice(6), "base64").toString().split(":");
        clientId = decodeURIComponent(id ?? "");
        secret = decodeURIComponent(sec ?? "");
      } catch {
        return oauthErr("invalid_client", "Malformed Basic credentials.", 401);
      }
    }
    try {
      if (!resourceMatches(ctx, p.resource)) throw new OAuthError("invalid_target", "Unknown resource.");
      const client = knownClient(ctx, clientId);
      authenticateClient(client, secret);
      const ok = (data: unknown) => json(data, 200, { pragma: "no-cache", ...oauthCors() });
      if (p.grant_type === "authorization_code") {
        return ok(exchangeCode(ctx, { code: p.code ?? "", clientId: client.clientId, redirectUri: p.redirect_uri ?? "", codeVerifier: p.code_verifier ?? "", resource: p.resource }));
      }
      if (p.grant_type === "refresh_token") {
        return ok(refreshTokens(ctx, { refreshToken: p.refresh_token ?? "", clientId: client.clientId, scope: p.scope }));
      }
      return oauthErr("unsupported_grant_type", "Use authorization_code or refresh_token.", 400);
    } catch (e: any) {
      if (e instanceof OAuthError) return oauthErr(e.code, e.message, e.status);
      console.error("[oauth token]", e);
      return oauthErr("server_error", "Token request failed.", 500);
    }
  });

  // ---- revocation (RFC 7009): always 200, also for unknown tokens ----------
  app.post("/oauth/revoke", async (c) => {
    if (overLimit("revoke:" + ip(c), 60, 600_000)) return tooManyRequests(120);
    try {
      const text = await readBodyText(c.req.raw, 16 * 1024);
      const type = c.req.header("content-type") ?? "";
      const p: Record<string, unknown> = type.includes("application/json") ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text));
      if (typeof p.token === "string" && p.token) revokeToken(ctx, p.token);
    } catch {
      /* RFC 7009: does not matter */
    }
    return new Response(null, { status: 200, headers: { "cache-control": "no-store", "access-control-allow-origin": "*" } });
  });

  // ---- consent -------------------------------------------------------------
  const consent = async (c: C) => authorize(ctx, c);
  app.get("/oauth/authorize", consent);
  app.post("/oauth/authorize", consent);

  return app;
}

/**
 * /oauth/authorize — the logged-in member allows an AI client to act as them.
 *
 * Security:
 *   - the form carries only the 8 known OAuth parameters (nothing else from
 *     the URL, so `decision` or grants cannot be smuggled in)
 *   - exactly one decision; extra rights only from the checkboxes
 *   - the form token is signed, bound to the user's session and valid 10 min
 *   - request errors are shown here, never redirected (otherwise the forum
 *     would be an open redirect through any registered client); only the
 *     user's decision goes to redirect_uri
 */
async function authorize(ctx: Ctx, c: C): Promise<Response> {
  const t = c.var.t;
  const tt = (key: string, fallback: string, params?: Record<string, string | number>) => {
    const s = t(key, params);
    return s === key ? fallback.replace(/\{(\w+)\}/g, (m, k) => (params?.[k] !== undefined ? String(params[k]) : m)) : s;
  };
  c.header("cache-control", "no-store");
  c.header("x-frame-options", "DENY");
  c.header("content-security-policy", "frame-ancestors 'none'");
  // Not "no-referrer": Chrome would then send `Origin: null` with the POST.
  c.header("referrer-policy", "same-origin");

  if (overLimit("authorize:" + (c.var.ip || "unknown"), 60, 600_000)) {
    return new Response("Too many requests. Try again later.", { status: 429, headers: { "retry-after": "120", "cache-control": "no-store" } });
  }

  const pick = (get: (k: string) => unknown) => {
    const out: Record<string, string> = {};
    for (const k of AUTHORIZE_PARAMS) {
      const v = get(k);
      if (typeof v === "string" && v !== "") out[k] = v.slice(0, 2048);
    }
    return out;
  };
  const isPost = c.req.method === "POST";
  let p = pick((k) => c.req.query(k));
  let decision = "";
  let grantWrite = false;
  let grantModerate = false;
  let formToken = "";
  let formExp = 0;
  if (isPost) {
    const fd = (await c.req.parseBody()) as Record<string, unknown>;
    const one = (k: string) => {
      const v = fd[k];
      return Array.isArray(v) ? (v.length === 1 ? String(v[0]) : "") : typeof v === "string" ? v : "";
    };
    p = pick((k) => one(k) || undefined);
    decision = one("decision");
    grantWrite = one("grant_write") === "1";
    grantModerate = one("grant_moderate") === "1";
    formToken = one("consent");
    formExp = Number(one("exp") || 0);
  }

  const user = c.var.user;
  // Login first — only then is the client verified (CIMD = fetching its
  // document), so an anonymous visitor cannot make the server fetch anything.
  if (!user) {
    if (!isPost && p.client_id && p.response_type === "code" && p.code_challenge) {
      const next = "/oauth/authorize?" + new URLSearchParams(p).toString();
      return c.redirect(`/login?next=${encodeURIComponent(next)}`, 302);
    }
  }

  const page = async (body: any, status = 200) => {
    const res = await c.var.render(t("oauth.title"), body, { status, noindex: true, layout: "plain" });
    try {
      res.headers.set("cache-control", "no-store");
      res.headers.set("x-frame-options", "DENY");
      res.headers.set("content-security-policy", "frame-ancestors 'none'");
      res.headers.set("referrer-policy", "same-origin");
    } catch {
      /* immutable headers: the c.header() values above apply */
    }
    return res;
  };
  const refuse = (detail: string, status = 400) =>
    page(
      <section class="card oauth-consent">
        <h1>{t("oauth.title")}</h1>
        <p class="notice bad">{t("oauth.invalid", { detail })}</p>
        <p><a href="/">{t("nav.index")}</a></p>
      </section>,
      status,
    );

  if (!user) return refuse("This request is not valid. Start the connection again from the AI app.");

  let client: OAuthClient;
  let redirectUri = p.redirect_uri ?? "";
  try {
    client = await resolveClient(ctx, p.client_id ?? "");
  } catch (e: any) {
    return refuse(e instanceof OAuthError ? e.message : "The client could not be verified.");
  }
  if (!redirectUri && client.redirectUris.length === 1) redirectUri = client.redirectUris[0];
  if (!redirectUri || !redirectMatches(client.redirectUris, redirectUri)) {
    return refuse("The redirect address of this client is not registered. The request was stopped.");
  }
  if (p.response_type !== "code") return refuse('Unsupported response_type (only "code" is supported).');
  if (!p.code_challenge || !/^[A-Za-z0-9_-]{43,128}$/.test(p.code_challenge) || (p.code_challenge_method ?? "") !== "S256") {
    return refuse("The request must use PKCE with S256.");
  }
  if (!resourceMatches(ctx, p.resource)) return refuse("The request is for an unknown resource.");

  const back = (params: Record<string, string>) => {
    const u = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    if (p.state) u.searchParams.set("state", p.state);
    u.searchParams.set("iss", origin(ctx));
    return new Response(null, { status: 302, headers: { location: u.toString(), "cache-control": "no-store" } });
  };

  const allowed = mcpScopesOf(user);
  if (allowed.size === 0) {
    return page(
      <section class="card oauth-consent">
        <h1>{t("oauth.title")}</h1>
        <p class="notice bad">{t("oauth.no_access")}</p>
        <p><a href="/">{t("nav.index")}</a></p>
      </section>,
      403,
    );
  }
  const requested = requestedScopes(p.scope, allowed);
  const tokenParams = { ...p, redirect_uri: redirectUri };
  const binding = `${user.id}:${c.var.csrf}`;

  if (isPost) {
    if (!checkConsentToken(ctx, tokenParams, binding, formExp, formToken)) {
      return refuse("The consent form expired or was tampered with. Start the connection again from the AI app.");
    }
    if (decision !== "allow" && decision !== "deny") return refuse("Invalid consent decision.");
    if (decision === "deny") return back({ error: "access_denied", error_description: "The user declined the request." });
    const scopes: McpScope[] = requested.filter(
      (s) => s === "forum.read" || (s === "forum.write" && grantWrite) || (s === "forum.moderate" && grantModerate),
    );
    if (scopes.length === 0) return back({ error: "access_denied", error_description: "No permission was granted." });
    const code = createCode(ctx, { clientId: client.clientId, userId: user.id, redirectUri, codeChallenge: p.code_challenge, scopes, resource: p.resource || mcpResource(ctx) });
    return back({ code });
  }

  if (requested.length === 0) {
    return page(
      <section class="card oauth-consent">
        <h1>{t("oauth.title")}</h1>
        <p class="notice bad">{t("oauth.no_access")}</p>
      </section>,
      403,
    );
  }

  const redirectHost = (() => {
    try {
      return new URL(redirectUri).host || redirectUri;
    } catch {
      return redirectUri;
    }
  })();
  const clientHost = client.kind === "cimd" ? (() => { try { return new URL(client.clientId).host; } catch { return ""; } })() : "";
  const loopback = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(redirectUri);
  const form = newConsent(ctx, tokenParams, binding);
  const board = ctx.settings.get("board.title");

  return page(
    <section class="card oauth-consent">
      <h1>{t("oauth.title")}</h1>
      <p>{t("oauth.intro", { client: client.name, board, user: user.username })}</p>
      <p class="muted">
        {clientHost
          ? tt("oauth.client_verified", "The client is verified by its domain {host}.", { host: clientHost })
          : tt("oauth.client_unverified", "The client registered itself automatically; its name is not verified.")}{" "}
        {t("oauth.redirect_note", { host: redirectHost })}
      </p>
      {loopback && (
        <p class="notice warn">
          {tt("oauth.loopback", "The return address is on this computer ({host}) — normal for desktop apps such as Claude Code. Allow it only if you started the connection yourself.", { host: redirectHost })}
        </p>
      )}
      <form method="post" action="/oauth/authorize">
        <p>{t("oauth.scopes")}</p>
        <ul class="checks">
          {requested.includes("forum.read") && (
            <li><label><input type="checkbox" checked disabled /> {t("oauth.scope.forum.read")}</label></li>
          )}
          {requested.includes("forum.write") && (
            <li><label><input type="checkbox" name="grant_write" value="1" checked /> {t("oauth.scope.forum.write")}</label></li>
          )}
          {requested.includes("forum.moderate") && (
            <li><label><input type="checkbox" name="grant_moderate" value="1" checked /> {t("oauth.scope.forum.moderate")}</label></li>
          )}
        </ul>
        <p class="muted">{tt("oauth.revoke_note", "Access lasts until you revoke it in your profile. Tokens renew automatically while the app is in use.")}</p>
        {Object.entries(tokenParams).map(([k, v]) => <input type="hidden" name={k} value={v} />)}
        <input type="hidden" name="_csrf" value={c.var.csrf} />
        <input type="hidden" name="consent" value={form.token} />
        <input type="hidden" name="exp" value={String(form.exp)} />
        <div class="actions">
          <button class="button ghost" type="submit" name="decision" value="deny">{t("oauth.deny")}</button>
          <button class="button" type="submit" name="decision" value="allow">{t("oauth.allow")}</button>
        </div>
      </form>
    </section>,
  );
}

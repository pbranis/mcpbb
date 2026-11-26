/**
 * OAuth 2.1 authorization server for MCP clients (Claude, ChatGPT, Claude Code, …).
 *
 *   - metadata: RFC 8414 (/.well-known/oauth-authorization-server) and
 *     RFC 9728 (/.well-known/oauth-protected-resource[/mcp])
 *   - clients: Client ID Metadata Documents (client_id is an https URL with a
 *     JSON description of the client — preferred since MCP 2026-07-28) and
 *     Dynamic Client Registration (RFC 7591, for older clients)
 *   - authorization code + PKCE S256, exact redirect_uri match (loopback with
 *     any port, RFC 8252), `iss` in the response (RFC 9207), `resource` (RFC 8707)
 *   - refresh tokens rotate; reusing an old refresh token (or an authorization
 *     code) revokes the whole grant — a stolen token stops working
 *
 * Consent is given by the logged-in forum user on /oauth/authorize. A grant
 * acts as that user. Tokens are random strings; the database keeps only their
 * SHA-256. Effective scopes are always intersected with the user's current
 * MCP rights, so taking rights away or banning applies immediately.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { now } from "../db/index.js";
import { audit } from "../forum/audit.js";
import { getUser, mcpScopesOf, MCP_SCOPES, type McpScope } from "../forum/users.js";
import type { Ctx, User } from "../forum/types.js";
import { NetError, safeFetch } from "./net.js";

export const SCOPES = MCP_SCOPES;
export const ACCESS_TTL = 60 * 60; // 1 h
export const REFRESH_TTL = 60 * 60 * 24 * 60; // 60 days
const CODE_TTL = 5 * 60;
const CIMD_TTL = 60 * 60;

export const PREFIX = { access: "mcpbb_at_", refresh: "mcpbb_rt_", code: "mcpbb_ac_", personal: "mcpbb_pat_" } as const;

export class OAuthError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const newToken = (prefix: string) => prefix + randomBytes(32).toString("base64url");
const parseJson = <T>(s: string | null | undefined, d: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : d;
  } catch {
    return d;
  }
};
const stripSlash = (s: string) => String(s).replace(/\/+$/, "");

// ---------------------------------------------------------------------------
// Addresses and metadata
// ---------------------------------------------------------------------------
export const origin = (ctx: Ctx) => ctx.config.publicUrl.replace(/\/+$/, "");
export const mcpResource = (ctx: Ctx) => `${origin(ctx)}/mcp`;

export function protectedResourceMetadata(ctx: Ctx) {
  const o = origin(ctx);
  return {
    resource: mcpResource(ctx),
    authorization_servers: [o],
    scopes_supported: [...SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: ctx.settings.get("board.title"),
    resource_documentation: `${o}/settings`,
  };
}

export function authorizationServerMetadata(ctx: Ctx) {
  const o = origin(ctx);
  return {
    issuer: o,
    authorization_endpoint: `${o}/oauth/authorize`,
    token_endpoint: `${o}/oauth/token`,
    registration_endpoint: `${o}/oauth/register`,
    revocation_endpoint: `${o}/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    // offline_access only here (not in PRM nor WWW-Authenticate): Claude and
    // ChatGPT use it to ask for a refresh token. We always issue one.
    scopes_supported: [...SCOPES, "offline_access"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${o}/settings`,
  };
}

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------
export interface OAuthClient {
  clientId: string;
  kind: "dcr" | "cimd";
  name: string;
  redirectUris: string[];
  secretHash: string | null;
  authMethod: string;
  metadata: Record<string, any>;
  createdAt: number;
}

interface ClientRow {
  id: string;
  name: string;
  redirect_uris: string;
  metadata: string | null;
  created_at: number;
  fetched_at: number | null;
}

function rowToClient(r: ClientRow): OAuthClient {
  const meta = parseJson<Record<string, any>>(r.metadata, {});
  return {
    clientId: r.id,
    kind: meta.kind === "cimd" || /^https:\/\//i.test(r.id) ? "cimd" : "dcr",
    name: r.name || r.id,
    redirectUris: parseJson<string[]>(r.redirect_uris, []),
    secretHash: typeof meta.secret_hash === "string" ? meta.secret_hash : null,
    authMethod: meta.token_endpoint_auth_method || "none",
    metadata: meta,
    createdAt: r.created_at ?? 0,
  };
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const loopHost = (h: string) => (h === "::1" ? "[::1]" : h);

export function validRedirectUri(u: string): boolean {
  try {
    const x = new URL(u);
    if (x.hash) return false;
    if (x.protocol === "https:") return true;
    if (x.protocol === "http:" && LOOPBACK.has(loopHost(x.hostname))) return true;
    // native apps with a private-use scheme (com.example.app:/callback)
    return /^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+:$/i.test(x.protocol);
  } catch {
    return false;
  }
}

/** Exact match; for loopback addresses the port is ignored (RFC 8252 §7.3). */
export function redirectMatches(registered: string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let r: URL;
  try {
    r = new URL(requested);
  } catch {
    return false;
  }
  if (r.protocol !== "http:" || !LOOPBACK.has(loopHost(r.hostname))) return false;
  return registered.some((reg) => {
    try {
      const g = new URL(reg);
      return g.protocol === "http:" && LOOPBACK.has(loopHost(g.hostname)) && g.pathname === r.pathname && g.search === r.search;
    } catch {
      return false;
    }
  });
}

export function registerClient(ctx: Ctx, body: any): Record<string, unknown> {
  const redirectUris: string[] = Array.isArray(body?.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (!redirectUris.length || redirectUris.length > 10 || !redirectUris.every(validRedirectUri)) {
    throw new OAuthError("invalid_redirect_uri", "redirect_uris must be https (or http loopback) URLs.");
  }
  const countDcr = () => ctx.db.value<number>("SELECT COUNT(*) FROM oauth_clients WHERE id NOT LIKE 'https://%'") ?? 0;
  if (countDcr() > 200) {
    // Cleanup: dynamically registered clients that never got access (Claude and
    // ChatGPT register right before the consent, so a day is plenty).
    ctx.db.run(
      "DELETE FROM oauth_clients WHERE id NOT LIKE 'https://%' AND created_at < ? AND id NOT IN (SELECT client_id FROM oauth_grants)",
      now() - 86400,
    );
    if (countDcr() > 1000) throw new OAuthError("temporarily_unavailable", "Too many registered clients.", 503);
  }
  const grantTypes: string[] = Array.isArray(body?.grant_types) ? body.grant_types.map(String) : ["authorization_code", "refresh_token"];
  if (grantTypes.some((g) => !["authorization_code", "refresh_token"].includes(g))) {
    throw new OAuthError("invalid_client_metadata", "Only authorization_code and refresh_token grants are supported.");
  }
  const method = ["client_secret_post", "client_secret_basic", "none"].includes(body?.token_endpoint_auth_method) ? body.token_endpoint_auth_method : "none";
  const clientId = "mcpbb_client_" + randomBytes(16).toString("base64url");
  const secret = method === "none" ? null : randomBytes(32).toString("base64url");
  const name = String(body?.client_name ?? "").replace(/[\u0000-\u001f]/g, "").slice(0, 120) || "MCP client";
  const issued = now();
  // Only short strings and valid https URLs are kept — nothing else from the body.
  const short = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : undefined);
  const httpsUrl = (v: unknown) => {
    const s = short(v, 512);
    try {
      return s && new URL(s).protocol === "https:" ? s : undefined;
    } catch {
      return undefined;
    }
  };
  const meta = {
    kind: "dcr",
    secret_hash: secret ? sha256(secret) : null,
    token_endpoint_auth_method: method,
    client_uri: httpsUrl(body?.client_uri),
    logo_uri: httpsUrl(body?.logo_uri),
    software_id: short(body?.software_id, 100),
    software_version: short(body?.software_version, 40),
    application_type: body?.application_type === "native" ? "native" : "web",
    scope: short(body?.scope, 200),
  };
  ctx.db.run(
    "INSERT INTO oauth_clients (id, name, redirect_uris, metadata, created_at) VALUES (?, ?, ?, ?, ?)",
    clientId, name, JSON.stringify(redirectUris), JSON.stringify(meta), issued,
  );
  audit(ctx, null, "mcp", "oauth.register", `oauth_client:${clientId}`, name);
  return {
    client_id: clientId,
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_id_issued_at: issued,
    client_name: name,
    redirect_uris: redirectUris,
    grant_types: grantTypes,
    response_types: ["code"],
    token_endpoint_auth_method: method,
  };
}

/** Client by client_id — for URL ids (CIMD) the document is fetched and verified. */
export async function resolveClient(ctx: Ctx, clientId: string): Promise<OAuthClient> {
  if (!clientId) throw new OAuthError("invalid_client", "client_id is required.");
  if (/^https:\/\//i.test(clientId)) return resolveCimdClient(ctx, clientId);
  return knownClient(ctx, clientId);
}

/**
 * Only a client the database already knows (no fetching). Used by the token
 * endpoint: a CIMD client must have gone through the consent page (= its
 * document was fetched after a user logged in), otherwise anyone could make
 * the server fetch arbitrary URLs.
 */
export function knownClient(ctx: Ctx, clientId: string): OAuthClient {
  if (!clientId) throw new OAuthError("invalid_client", "client_id is required.");
  const row = ctx.db.get<ClientRow>("SELECT * FROM oauth_clients WHERE id = ?", clientId);
  if (!row) throw new OAuthError("invalid_client", "Unknown client_id. Register the client first.");
  return rowToClient(row);
}

/** Replaceable in tests. */
export let cimdFetcher: (url: string) => Promise<{ status: number; body: Buffer }> = (url) =>
  safeFetch(url, { maxBytes: 64 * 1024, timeoutMs: 6000, httpsOnly: true, followRedirects: false, accept: "application/json" });
export function setCimdFetcher(f: typeof cimdFetcher): void {
  cimdFetcher = f;
}

async function resolveCimdClient(ctx: Ctx, clientId: string): Promise<OAuthClient> {
  let u: URL;
  try {
    u = new URL(clientId);
  } catch {
    throw new OAuthError("invalid_client", "client_id URL is invalid.");
  }
  if (u.protocol !== "https:" || u.pathname === "/" || u.hash || u.username || u.password) {
    throw new OAuthError("invalid_client", "client_id metadata URL must be https with a path.");
  }
  const cached = ctx.db.get<ClientRow>("SELECT * FROM oauth_clients WHERE id = ?", clientId);
  if (cached && now() - (cached.fetched_at ?? 0) < CIMD_TTL) return rowToClient(cached);

  let doc: any;
  try {
    // No redirects, public addresses only (checked at connect time), max 64 kB.
    const res = await cimdFetcher(clientId);
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    doc = JSON.parse(res.body.toString("utf8"));
  } catch (e: any) {
    if (cached) return rowToClient(cached); // temporary outage: last known version
    // No details — the message could otherwise leak the start of the fetched content.
    console.warn("[oauth] CIMD fetch failed:", clientId.slice(0, 200), String(e instanceof NetError ? e.code : e?.message ?? e).slice(0, 120));
    throw new OAuthError("invalid_client", "Cannot load the client metadata document (it must be a JSON document served over https).");
  }
  if (doc?.client_id !== clientId) throw new OAuthError("invalid_client", "client_id in the metadata document does not match its URL.");
  const redirectUris: string[] = Array.isArray(doc.redirect_uris) ? doc.redirect_uris.map(String).filter(validRedirectUri) : [];
  if (!redirectUris.length) throw new OAuthError("invalid_client", "The client metadata document has no valid redirect_uris.");
  const name = String(doc.client_name ?? u.hostname).replace(/[\u0000-\u001f]/g, "").slice(0, 120);
  const meta = {
    kind: "cimd",
    token_endpoint_auth_method: "none",
    client_uri: String(doc.client_uri ?? "").slice(0, 512),
    logo_uri: String(doc.logo_uri ?? "").slice(0, 512),
    host: u.hostname,
  };
  ctx.db.run(
    `INSERT INTO oauth_clients (id, name, redirect_uris, metadata, created_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, redirect_uris = excluded.redirect_uris, metadata = excluded.metadata, fetched_at = excluded.fetched_at`,
    clientId, name, JSON.stringify(redirectUris.slice(0, 10)), JSON.stringify(meta), now(), now(),
  );
  return rowToClient(ctx.db.get<ClientRow>("SELECT * FROM oauth_clients WHERE id = ?", clientId)!);
}

/** Client authentication at the token endpoint (public client = PKCE only). */
export function authenticateClient(client: OAuthClient, secret: string | null): void {
  if (!client.secretHash) return;
  if (!secret) throw new OAuthError("invalid_client", "Client authentication required.", 401);
  const a = Buffer.from(sha256(secret), "hex");
  const b = Buffer.from(client.secretHash, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new OAuthError("invalid_client", "Invalid client credentials.", 401);
}

// ---------------------------------------------------------------------------
// Consent form protection
// ---------------------------------------------------------------------------
/** Parameters the consent form may carry (nothing else from the URL gets in). */
export const AUTHORIZE_PARAMS = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "scope", "state", "resource"] as const;
const CONSENT_TTL = 10 * 60;

/** Form token: signed parameters + the user's session binding + expiry. */
export function consentToken(ctx: Ctx, params: Record<string, string>, binding: string, exp: number): string {
  const payload = AUTHORIZE_PARAMS.map((k) => params[k] ?? "").join("|");
  return createHmac("sha256", ctx.config.secret).update(`consent|${payload}|${sha256(binding)}|${exp}`).digest("base64url");
}

export function newConsent(ctx: Ctx, params: Record<string, string>, binding: string): { token: string; exp: number } {
  const exp = now() + CONSENT_TTL;
  return { token: consentToken(ctx, params, binding, exp), exp };
}

export function checkConsentToken(ctx: Ctx, params: Record<string, string>, binding: string, exp: number, tokenValue: string): boolean {
  if (!Number.isFinite(exp) || exp < now() || exp > now() + CONSENT_TTL) return false;
  const a = Buffer.from(consentToken(ctx, params, binding, exp));
  const b = Buffer.from(tokenValue ?? "");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Requested scope → the scopes to offer. Unknown values (offline_access …) are
 * ignored; no known scope requested = everything the user may grant.
 */
export function requestedScopes(scope: string | null | undefined, allowed: Set<McpScope>): McpScope[] {
  const asked = String(scope ?? "").split(/\s+/).filter(Boolean);
  const valid = SCOPES.filter((s) => asked.includes(s));
  return (valid.length ? valid : [...SCOPES]).filter((s) => allowed.has(s));
}

// ---------------------------------------------------------------------------
// Codes and tokens
// ---------------------------------------------------------------------------
export function createCode(
  ctx: Ctx,
  p: { clientId: string; userId: number; redirectUri: string; codeChallenge: string; scopes: string[]; resource: string },
): string {
  const code = newToken(PREFIX.code);
  ctx.db.run(
    `INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, scopes, code_challenge, resource, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    sha256(code), p.clientId, p.userId, p.redirectUri, p.scopes.join(" "), p.codeChallenge, p.resource, now() + CODE_TTL,
  );
  ctx.db.run("DELETE FROM oauth_codes WHERE expires_at < ?", now() - 3600);
  return code;
}

function issueTokens(ctx: Ctx, grantId: string, scopes: string) {
  const access = newToken(PREFIX.access);
  const refresh = newToken(PREFIX.refresh);
  const t = now();
  ctx.db.run("INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at) VALUES (?, ?, 'access', ?)", sha256(access), grantId, t + ACCESS_TTL);
  ctx.db.run("INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at) VALUES (?, ?, 'refresh', ?)", sha256(refresh), grantId, t + REFRESH_TTL);
  ctx.db.run("DELETE FROM oauth_tokens WHERE expires_at < ?", t - 86400);
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refresh, scope: scopes };
}

export function revokeGrant(ctx: Ctx, grantId: string, reason: string, actor: User | null = null): void {
  const g = ctx.db.get<{ id: string; user_id: number }>("SELECT id, user_id FROM oauth_grants WHERE id = ?", grantId);
  if (!g) return;
  ctx.db.tx(() => {
    ctx.db.run("UPDATE oauth_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?", now(), grantId);
    ctx.db.run("DELETE FROM oauth_tokens WHERE grant_id = ?", grantId);
  });
  audit(ctx, actor ?? getUser(ctx, g.user_id) ?? null, "mcp", "oauth.revoke", `oauth_grant:${grantId.slice(0, 12)}`, reason);
}

export function exchangeCode(
  ctx: Ctx,
  p: { code: string; clientId: string; redirectUri: string; codeVerifier: string; resource?: string | null },
) {
  const codeHash = sha256(p.code);
  const row = ctx.db.get<{
    code_hash: string; client_id: string; user_id: number; redirect_uri: string; scopes: string; code_challenge: string; resource: string | null; expires_at: number;
  }>("SELECT * FROM oauth_codes WHERE code_hash = ?", codeHash);
  if (!row) {
    // A used code is deleted, but its grant keeps the code's hash as id:
    // a second use revokes everything issued from it (RFC 6749 §4.1.2).
    if (ctx.db.get("SELECT 1 FROM oauth_grants WHERE id = ? AND revoked_at IS NULL", codeHash)) {
      revokeGrant(ctx, codeHash, "authorization code reused");
      throw new OAuthError("invalid_grant", "Authorization code already used.");
    }
    throw new OAuthError("invalid_grant", "Invalid authorization code.");
  }
  if (row.expires_at < now()) throw new OAuthError("invalid_grant", "Authorization code expired.");
  if (row.client_id !== p.clientId) throw new OAuthError("invalid_grant", "Code was issued to another client.");
  if (row.redirect_uri !== p.redirectUri) throw new OAuthError("invalid_grant", "redirect_uri does not match the authorization request.");
  if (!p.codeVerifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(p.codeVerifier)) throw new OAuthError("invalid_grant", "Invalid code_verifier.");
  const challenge = createHash("sha256").update(p.codeVerifier).digest("base64url");
  if (challenge !== row.code_challenge) throw new OAuthError("invalid_grant", "PKCE verification failed.");
  if (p.resource && row.resource && stripSlash(p.resource) !== stripSlash(row.resource)) {
    throw new OAuthError("invalid_target", "resource does not match the authorization request.");
  }
  const user = getUser(ctx, row.user_id);
  const allowed = user ? mcpScopesOf(user) : new Set<McpScope>();
  const scopes = row.scopes.split(" ").filter((s) => allowed.has(s as McpScope));
  if (!user || scopes.length === 0) throw new OAuthError("invalid_grant", "The user no longer has MCP access.");
  const grantId = codeHash;
  const tokens = ctx.db.tx(() => {
    ctx.db.run("DELETE FROM oauth_codes WHERE code_hash = ?", codeHash);
    ctx.db.run(
      "INSERT INTO oauth_grants (id, client_id, user_id, scopes, resource, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      grantId, row.client_id, row.user_id, scopes.join(" "), row.resource, now(), now(),
    );
    return issueTokens(ctx, grantId, scopes.join(" "));
  });
  const client = ctx.db.get<{ name: string }>("SELECT name FROM oauth_clients WHERE id = ?", row.client_id);
  audit(ctx, user, "mcp", "oauth.grant", `oauth_grant:${grantId.slice(0, 12)}`, `${client?.name ?? row.client_id}: ${scopes.join(" ")}`);
  return tokens;
}

export function refreshTokens(ctx: Ctx, p: { refreshToken: string; clientId: string; scope?: string | null }) {
  const row = ctx.db.get<{ token_hash: string; grant_id: string; expires_at: number; used_at: number | null }>(
    "SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'", sha256(p.refreshToken),
  );
  if (!row) throw new OAuthError("invalid_grant", "Invalid refresh token.");
  const grant = ctx.db.get<{ id: string; client_id: string; user_id: number; scopes: string; revoked_at: number | null }>(
    "SELECT * FROM oauth_grants WHERE id = ?", row.grant_id,
  );
  if (!grant || grant.revoked_at) throw new OAuthError("invalid_grant", "Access was revoked.");
  if (grant.client_id !== p.clientId) throw new OAuthError("invalid_grant", "Refresh token was issued to another client.");
  if (row.used_at) {
    revokeGrant(ctx, row.grant_id, "refresh token reused — possible theft");
    throw new OAuthError("invalid_grant", "Refresh token already used.");
  }
  if (row.expires_at < now()) throw new OAuthError("invalid_grant", "Refresh token expired.");
  const user = getUser(ctx, grant.user_id);
  const allowed = user ? mcpScopesOf(user) : new Set<McpScope>();
  let scopes = grant.scopes.split(" ").filter((s) => allowed.has(s as McpScope));
  if (p.scope) {
    const want = SCOPES.filter((s) => String(p.scope).split(/\s+/).includes(s));
    if (want.some((s) => !grant.scopes.split(" ").includes(s))) throw new OAuthError("invalid_scope", "Requested scope exceeds the original grant.");
    if (want.length) scopes = scopes.filter((s) => want.includes(s as McpScope));
  }
  if (!user || scopes.length === 0) {
    revokeGrant(ctx, grant.id, "user lost MCP access");
    throw new OAuthError("invalid_grant", "The user no longer has MCP access.");
  }
  return ctx.db.tx(() => {
    ctx.db.run("UPDATE oauth_tokens SET used_at = ? WHERE token_hash = ?", now(), row.token_hash);
    // Old access tokens of this grant die with the rotation.
    ctx.db.run("DELETE FROM oauth_tokens WHERE grant_id = ? AND kind = 'access'", grant.id);
    ctx.db.run("UPDATE oauth_grants SET scopes = ?, last_used_at = ? WHERE id = ?", scopes.join(" "), now(), grant.id);
    return issueTokens(ctx, grant.id, scopes.join(" "));
  });
}

/** RFC 7009. A refresh token revokes the whole grant; an access token only itself. */
export function revokeToken(ctx: Ctx, value: string): void {
  const row = ctx.db.get<{ token_hash: string; grant_id: string; kind: string }>("SELECT * FROM oauth_tokens WHERE token_hash = ?", sha256(value));
  if (row) {
    if (row.kind === "refresh") revokeGrant(ctx, row.grant_id, "revoked by client");
    else ctx.db.run("DELETE FROM oauth_tokens WHERE token_hash = ?", row.token_hash);
    return;
  }
  if (value.startsWith(PREFIX.personal)) {
    ctx.db.run("UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE token_hash = ?", now(), sha256(value));
  }
}

export function resourceMatches(ctx: Ctx, requested: string | null | undefined): boolean {
  if (!requested) return true;
  return stripSlash(requested) === stripSlash(mcpResource(ctx));
}

// ---------------------------------------------------------------------------
// Bearer verification for /mcp
// ---------------------------------------------------------------------------
export interface Principal {
  user: User;
  /** token scopes ∩ the user's current MCP rights */
  scopes: Set<McpScope>;
  kind: "oauth" | "personal";
  clientName: string;
  /** grant id or api token id — key for rate limits */
  key: string;
}

const lastTouch = new Map<string, number>();
function touch(key: string, fn: () => void): void {
  const t = Date.now();
  if ((lastTouch.get(key) ?? 0) < t - 60_000) {
    lastTouch.set(key, t);
    fn();
  }
}

export function verifyBearer(ctx: Ctx, value: string): Principal | null {
  if (!value) return null;
  if (value.startsWith(PREFIX.access)) {
    const row = ctx.db.get<{ grant_id: string; expires_at: number; user_id: number; scopes: string; resource: string | null; revoked_at: number | null; client_name: string | null; client_id: string }>(
      `SELECT t.grant_id, t.expires_at, g.user_id, g.scopes, g.resource, g.revoked_at, g.client_id, c.name AS client_name
         FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id LEFT JOIN oauth_clients c ON c.id = g.client_id
        WHERE t.token_hash = ? AND t.kind = 'access'`,
      sha256(value),
    );
    if (!row || row.revoked_at || row.expires_at < now()) return null;
    // A token issued for another resource (audience) is not accepted.
    if (row.resource && stripSlash(row.resource) !== stripSlash(mcpResource(ctx))) return null;
    const user = getUser(ctx, row.user_id);
    if (!user) return null;
    const allowed = mcpScopesOf(user);
    const scopes = new Set(row.scopes.split(" ").filter((s): s is McpScope => allowed.has(s as McpScope)));
    if (scopes.size === 0) return null;
    touch(row.grant_id, () => ctx.db.run("UPDATE oauth_grants SET last_used_at = ? WHERE id = ?", now(), row.grant_id));
    return { user, scopes, kind: "oauth", clientName: row.client_name || row.client_id, key: `g:${row.grant_id}` };
  }
  if (value.startsWith(PREFIX.personal)) {
    const row = ctx.db.get<{ id: number; user_id: number; name: string; scopes: string; expires_at: number | null; revoked_at: number | null }>(
      "SELECT * FROM api_tokens WHERE token_hash = ?", sha256(value),
    );
    if (!row || row.revoked_at || (row.expires_at && row.expires_at < now())) return null;
    const user = getUser(ctx, row.user_id);
    if (!user) return null;
    const allowed = mcpScopesOf(user);
    const scopes = new Set(row.scopes.split(" ").filter((s): s is McpScope => allowed.has(s as McpScope)));
    if (scopes.size === 0) return null;
    touch(`pat:${row.id}`, () => ctx.db.run("UPDATE api_tokens SET last_used_at = ? WHERE id = ?", now(), row.id));
    return { user, scopes, kind: "personal", clientName: `token "${row.name}"`, key: `pat:${row.id}` };
  }
  return null;
}

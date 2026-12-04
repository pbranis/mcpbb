/**
 * "Continue with Google / Microsoft / Apple": OpenID Connect authorization code
 * flow (with PKCE where the provider supports it). The in-flight state (state,
 * nonce, verifier, where to return) travels in a short-lived AES-GCM sealed
 * cookie, so no server-side storage. The id_token comes straight from the
 * provider's token endpoint over TLS; we still check iss, aud, nonce and expiry.
 *
 * Apple differs in three ways: the client secret is a short-lived ES256 JWT the
 * server signs with its .p8 key; asking for name and email makes Apple answer
 * with a cross-site POST (response_mode=form_post) instead of a redirect; and the
 * member's name comes only once, in that POST, never in the id_token.
 */
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, randomBytes, sign } from "node:crypto";
import type { Config } from "../config.js";
import { safeEqual } from "./util.js";

export type ProviderId = "google" | "microsoft" | "apple";

export interface Provider {
  id: ProviderId;
  label: string;
  discovery: string;
  clientId: string;
  /** the client secret sent to the token endpoint (Apple: a freshly signed JWT) */
  secret: () => string;
  /** Apple: the answer arrives as a POST (response_mode=form_post), scopes "name email", no PKCE */
  formPost?: boolean;
  /** issuer check: exact string, or a RegExp for multi-tenant Microsoft */
  issuer: string | RegExp;
  /** whether `email` from this provider can be trusted to link existing accounts */
  trustEmail: (claims: Record<string, any>) => boolean;
}

export function providers(config: Config): Provider[] {
  const out: Provider[] = [];
  const g = config.providers.google;
  if (g) {
    out.push({
      id: "google", label: "Google",
      discovery: "https://accounts.google.com/.well-known/openid-configuration",
      clientId: g.clientId, secret: () => g.clientSecret,
      issuer: /^https:\/\/accounts\.google\.com$|^accounts\.google\.com$/,
      trustEmail: (c) => c.email_verified === true || c.email_verified === "true",
    });
  }
  const m = config.providers.microsoft;
  if (m) {
    const multi = ["common", "organizations", "consumers"].includes(m.tenant);
    out.push({
      id: "microsoft", label: m.label,
      discovery: `https://login.microsoftonline.com/${encodeURIComponent(m.tenant)}/v2.0/.well-known/openid-configuration`,
      clientId: m.clientId, secret: () => m.clientSecret,
      issuer: multi ? /^https:\/\/login\.microsoftonline\.com\/[0-9a-f-]{36}\/v2\.0$/ : `https://login.microsoftonline.com/${m.tenant}/v2.0`,
      // a single-tenant (organisation) login is managed by the organisation, and so are the
      // tenants listed as trusted; other multi-tenant and personal-account emails are not verified
      trustEmail: (c) => !multi || (typeof c.tid === "string" && m.trustedTenants.includes(c.tid.toLowerCase())
        && String(c.iss).toLowerCase() === `https://login.microsoftonline.com/${c.tid.toLowerCase()}/v2.0`),
    });
  }
  const a = config.providers.apple;
  if (a) {
    out.push({
      id: "apple", label: "Apple",
      discovery: "https://appleid.apple.com/.well-known/openid-configuration",
      clientId: a.clientId, secret: () => appleClientSecret(a), formPost: true,
      issuer: "https://appleid.apple.com",
      // Apple verifies every address it hands out, the private relay ones (…@privaterelay.appleid.com) too
      trustEmail: (c) => c.email_verified === true || c.email_verified === "true",
    });
  }
  return out;
}

const appleSecrets = new Map<string, { until: number; jwt: string }>();

/**
 * The client secret Apple expects: a JWT signed with the team's .p8 key (ES256),
 * iss = Team ID, sub = Services ID. Apple accepts up to six months; we sign one
 * for a day and reuse it for twelve hours.
 */
export function appleClientSecret(a: { clientId: string; teamId: string; keyId: string; privateKey: string }): string {
  const hit = appleSecrets.get(a.clientId);
  if (hit && hit.until > Date.now()) return hit.jwt;
  const iat = Math.floor(Date.now() / 1000);
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = `${b64({ alg: "ES256", kid: a.keyId })}.${b64({ iss: a.teamId, iat, exp: iat + 86_400, aud: "https://appleid.apple.com", sub: a.clientId })}`;
  const sig = sign("sha256", Buffer.from(head), { key: createPrivateKey(a.privateKey), dsaEncoding: "ieee-p1363" }).toString("base64url");
  const jwt = `${head}.${sig}`;
  appleSecrets.set(a.clientId, { until: Date.now() + 12 * 3_600_000, jwt });
  return jwt;
}

interface Meta { issuer: string; authorization_endpoint: string; token_endpoint: string }
const metaCache = new Map<string, { at: number; meta: Meta }>();

async function metadata(p: Provider): Promise<Meta> {
  const hit = metaCache.get(p.discovery);
  if (hit && Date.now() - hit.at < 86_400_000) return hit.meta;
  const res = await fetch(p.discovery, { signal: AbortSignal.timeout(15_000) });
  const meta = (await res.json().catch(() => null)) as Meta | null;
  if (!res.ok || !meta?.authorization_endpoint || !meta.token_endpoint) throw new Error(`discovery failed (HTTP ${res.status})`);
  metaCache.set(p.discovery, { at: Date.now(), meta });
  return meta;
}

export interface Pending { p: ProviderId; state: string; nonce: string; verifier: string; next: string; at: number }

const key = (secret: string) => createHash("sha256").update(`oidc-pending:${secret}`).digest();

export function seal(secret: string, v: Pending): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(secret), iv);
  const enc = Buffer.concat([c.update(JSON.stringify(v), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64url");
}

export function unseal(secret: string, s: string): Pending | null {
  try {
    const b = Buffer.from(s, "base64url");
    const d = createDecipheriv("aes-256-gcm", key(secret), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"));
  } catch {
    return null;
  }
}

const rand = (n: number) => randomBytes(n).toString("base64url");

export async function beginLogin(p: Provider, redirectUri: string, next: string): Promise<{ url: string; pending: Pending }> {
  const meta = await metadata(p);
  const pending: Pending = { p: p.id, state: rand(24), nonce: rand(24), verifier: rand(48), next, at: Date.now() };
  const q = p.formPost
    ? new URLSearchParams({
        client_id: p.clientId,
        response_type: "code",
        response_mode: "form_post",
        redirect_uri: redirectUri,
        scope: "name email",
        state: pending.state,
        nonce: pending.nonce,
      })
    : new URLSearchParams({
        client_id: p.clientId,
        response_type: "code",
        redirect_uri: redirectUri,
        scope: "openid email profile",
        state: pending.state,
        nonce: pending.nonce,
        code_challenge: createHash("sha256").update(pending.verifier).digest("base64url"),
        code_challenge_method: "S256",
        prompt: "select_account",
      });
  return { url: `${meta.authorization_endpoint}?${q}`, pending };
}

export interface Identity { subject: string; email: string | null; emailTrusted: boolean; name: string | null; logins: string[] }

function jwtClaims(jwt: string): Record<string, any> | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/** Apple's one-time `user` field: {"name": {"firstName": "…", "lastName": "…"}, "email": "…"}. */
function appleName(user: string | null): string | null {
  try {
    const n = JSON.parse(user ?? "null")?.name;
    const name = [n?.firstName, n?.lastName].filter((x) => typeof x === "string" && x.trim()).join(" ").trim();
    return name || null;
  } catch {
    return null;
  }
}

/** `query`: the callback's parameters — the query string, or for Apple the POSTed form. */
export async function finishLogin(p: Provider, redirectUri: string, pending: Pending, query: URLSearchParams): Promise<Identity> {
  if (query.get("error")) throw new Error(query.get("error_description") ?? query.get("error")!);
  const state = query.get("state") ?? "";
  if (!state || !safeEqual(state, pending.state)) throw new Error("state mismatch");
  if (Date.now() - pending.at > 10 * 60_000) throw new Error("the sign-in took too long");
  const code = query.get("code");
  if (!code) throw new Error("no authorization code");
  const meta = await metadata(p);
  const res = await fetch(meta.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code, redirect_uri: redirectUri,
      client_id: p.clientId, client_secret: p.secret(),
      ...(p.formPost ? {} : { code_verifier: pending.verifier }),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const tok = (await res.json().catch(() => null)) as { id_token?: string; error?: string; error_description?: string } | null;
  if (!res.ok || !tok?.id_token) throw new Error(tok?.error_description ?? tok?.error ?? `token endpoint HTTP ${res.status}`);
  const c = jwtClaims(tok.id_token);
  if (!c) throw new Error("invalid id_token");
  const issOk = typeof p.issuer === "string" ? c.iss === p.issuer : p.issuer.test(String(c.iss));
  if (!issOk) throw new Error("unexpected issuer");
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes(p.clientId)) throw new Error("id_token audience mismatch");
  if (!c.nonce || !safeEqual(String(c.nonce), pending.nonce)) throw new Error("nonce mismatch");
  if (typeof c.exp === "number" && c.exp * 1000 < Date.now() - 60_000) throw new Error("id_token expired");
  const subject = p.id === "microsoft" && c.tid ? `${c.tid}:${c.oid ?? c.sub}` : String(c.sub);
  const upn = typeof c.preferred_username === "string" && c.preferred_username.includes("@") ? c.preferred_username : null;
  const email = typeof c.email === "string" ? c.email : upn;
  const trusted = p.trustEmail(c);
  return {
    subject, email, emailTrusted: !!email && trusted,
    name: typeof c.name === "string" ? c.name : p.id === "apple" ? appleName(query.get("user")) : null,
    // names an administrator may assign to a member in advance (mcpbb user … --sso), only when vouched for
    logins: trusted ? [...new Set([email, upn].filter((x): x is string => !!x).map((x) => x.toLowerCase()))] : [],
  };
}
